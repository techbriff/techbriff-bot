# Techbriff Bot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serviço Node/TS multi-tenant que envia avisos dos apps da Techbriff (nham!, Habitaê, Vision) pelo WhatsApp Cloud API e responde perguntas dos clientes finais com Gemini + function calling.

**Architecture:** Um processo Fastify (HTTP) + workers pg-boss no mesmo Postgres. Módulos isolados: `tenants`, `ingest`, `notifier`, `conversation`, `ai`, `tools`, `channels/whatsapp`, `admin`. Só `channels/whatsapp` conhece a Meta; só `ai` conhece o Gemini.

**Tech Stack:** Node 22, TypeScript (strict, ESM), Fastify 5, `pg`, `pg-boss` 10, `zod`, `@google/genai`, `libphonenumber-js`, Vitest, `@testcontainers/postgresql`.

**Spec:** `docs/superpowers/specs/2026-11-09-techbriff-bot-design.md`

## Global Constraints

- Telefones sempre em E.164 (`+5511999999999`) dentro do sistema.
- Janela de atendimento: 24 h desde `contacts.last_inbound_at`.
- Handoff: `mode = 'human'` por 12 h.
- Limites: `ai_daily_limit` padrão 500 por tenant/dia; 20 mensagens/hora por telefone.
- Gemini: timeout 10 s, até 2 retries com backoff exponencial; máx. 3 rodadas de function calling; últimas 10 mensagens no contexto.
- Envio WhatsApp: 5 tentativas com backoff exponencial para erros temporários.
- Segredos (`wa_access_token`, `app_api_key`, `app_webhook_secret`) criptografados com AES-256-GCM; chave em `ENCRYPTION_KEY` (32 bytes base64).
- Retenção de mensagens: 180 dias (padrão).
- O telefone usado pelas ferramentas é sempre o do remetente, injetado pelo bot — nunca argumento do modelo.
- Resposta fixa de falha da IA: `Já vou verificar e te respondo em instantes.`
- Resposta fixa para mídia não textual: `Por enquanto eu só consigo ler mensagens de texto. Pode escrever sua dúvida?`
- Todo código de produção sai de um teste que falhou antes (TDD).

## Review Focus

1. **Telefone em formatos diferentes** — o app manda `(11) 99999-9999` ou `11999999999`, a Meta manda `5511999999999` sem `+`; todos devem cair no mesmo contato. (Task 2, `normalizePhone`; Task 6 e Task 8 usam.)
2. **Webhook da Meta em lote** — um POST com várias mensagens e status, inclusive status de `wamid` desconhecido; tudo processado, desconhecido ignorado sem erro. (Task 4 e Task 8.)
3. **Mensagens seguidas do mesmo cliente** — duas mensagens em 1 s não podem gerar duas chamadas paralelas ao Gemini nem respostas fora de ordem. (Task 10, `singletonKey` por contato.)
4. **Template com variável faltando no payload** — falha permanente com erro claro; nunca envia "undefined". (Task 7.)
5. **Token do tenant expirado (erro 190 da Meta)** — falha permanente, sem retry, visível em `admin`. (Task 4 e Task 7.)

---

## File Structure

```
src/
  config.ts                 env validado com zod
  db/pool.ts                Pool pg
  db/migrate.ts             roda migrations/*.sql em ordem
  db/migrations/001_init.sql
  lib/crypto.ts             encrypt/decrypt AES-GCM
  lib/hmac.ts               sign/verify sha256
  lib/phone.ts              normalizePhone
  tenants/repo.ts           CRUD tenants (decripta segredos)
  contacts/repo.ts          upsert, janela, modo
  messages/repo.ts          gravar/atualizar mensagens
  channels/channel.ts       interface Channel
  channels/whatsapp.ts      envio, verificação, parse de webhook
  ingest/routes.ts          POST /events
  notifier/render.ts        evento → mensagem
  notifier/worker.ts        job notify
  webhooks/routes.ts        GET/POST /webhooks/whatsapp
  ai/gemini.ts              chat com tools, retries
  tools/index.ts            ferramentas por app_type
  tools/appClient.ts        HTTP para API do app
  conversation/prompt.ts    prompts por app_type
  conversation/limits.ts    limites
  conversation/worker.ts    job inbound
  admin/routes.ts           tenants, templates, falhas
  queue.ts                  pg-boss + nomes de filas
  server.ts                 monta Fastify
  index.ts                  sobe server + workers
tests/                      espelha src/; tests/helpers/db.ts sobe Postgres
```

---

### Task 1: Projeto, config e banco

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `src/config.ts`, `src/db/pool.ts`, `src/db/migrate.ts`, `src/db/migrations/001_init.sql`, `tests/helpers/db.ts`
- Test: `tests/db/migrate.test.ts`, `tests/config.test.ts`

**Interfaces:**
- Produces: `loadConfig(env = process.env): Config`; `createPool(url: string): pg.Pool`; `migrate(pool: pg.Pool): Promise<void>`; `startTestDb(): Promise<{ pool: pg.Pool; url: string; stop(): Promise<void> }>` (testcontainers `postgres:16`, já migrado); `truncateAll(pool)`.
- `Config`: `{ port: number; databaseUrl: string; encryptionKey: Buffer; metaAppSecret: string; metaVerifyToken: string; waGraphVersion: string /* default 'v23.0' */; geminiApiKey: string; geminiModel: string; adminToken: string }`.

- [ ] **Step 1: Instalar dependências** — `npm i fastify pg pg-boss zod @google/genai libphonenumber-js` e `npm i -D typescript tsx vitest @types/node @types/pg @testcontainers/postgresql`. Scripts: `dev`, `build`, `test` (`vitest run`), `migrate`.
- [ ] **Step 2: Testes que falham**
  - `config.test.ts`: `loadConfig` sem `DATABASE_URL` lança erro citando `DATABASE_URL`; `ENCRYPTION_KEY` que não decodifica para 32 bytes lança; `waGraphVersion` padrão é `'v23.0'`.
  - `migrate.test.ts`: após `startTestDb()`, existem as tabelas `tenants, contacts, events, messages, templates, ai_logs, ai_usage`; rodar `migrate` duas vezes não falha.
- [ ] **Step 3: Rodar** `npx vitest run tests/config.test.ts tests/db` — Expected: FAIL.
- [ ] **Step 4: Implementar.** `001_init.sql` exatamente com as colunas da spec §4, mais: `tenants.wa_phone_number_id UNIQUE`; `contacts UNIQUE(tenant_id, phone)`, `mode text NOT NULL DEFAULT 'bot' CHECK (mode IN ('bot','human'))`; `events UNIQUE(tenant_id, event_id)`, `status text NOT NULL DEFAULT 'received'` (`received|sent|skipped|failed`); `messages.wamid UNIQUE`; `templates PRIMARY KEY(tenant_id, event_type)`; `ai_usage PRIMARY KEY(tenant_id, day)`; `tenants.ai_daily_limit int NOT NULL DEFAULT 500`. `migrate` grava versões aplicadas em `schema_migrations`.
- [ ] **Step 5: Rodar** — Expected: PASS.
- [ ] **Step 6: Commit** `chore: scaffold, config e schema inicial`

### Task 2: Utilitários (crypto, HMAC, telefone)

**Files:**
- Create: `src/lib/crypto.ts`, `src/lib/hmac.ts`, `src/lib/phone.ts`
- Test: `tests/lib/crypto.test.ts`, `tests/lib/hmac.test.ts`, `tests/lib/phone.test.ts`

**Interfaces:**
- Produces: `encrypt(plain: string, key: Buffer): string` (formato `iv.tag.ciphertext` base64); `decrypt(blob: string, key: Buffer): string`; `signSha256(body: string | Buffer, secret: string): string` (retorna `sha256=<hex>`); `verifySha256(body, secret, header: string | undefined): boolean` (comparação em tempo constante); `normalizePhone(raw: string, defaultCountry = 'BR'): string | null`.

- [ ] **Step 1: Testes que falham**
  - `decrypt(encrypt('abc', k), k) === 'abc'`; dois `encrypt` do mesmo texto diferem; `decrypt` com chave errada lança.
  - `verifySha256(b, s, signSha256(b, s))` true; header `undefined`, sem prefixo `sha256=`, ou de outro corpo → false.
  - `normalizePhone('(11) 99999-9999')`, `normalizePhone('11999999999')`, `normalizePhone('5511999999999')`, `normalizePhone('+55 11 99999-9999')` → todos `'+5511999999999'`; `normalizePhone('abc')` → `null`.
- [ ] **Step 2: Rodar** `npx vitest run tests/lib` — FAIL.
- [ ] **Step 3: Implementar** com `node:crypto` (`aes-256-gcm`, IV 12 bytes, `timingSafeEqual`) e `libphonenumber-js` (`parsePhoneNumberFromString`; se falhar com país padrão e o texto começar com `55`, tentar com `+` na frente).
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: utilitários de crypto, hmac e telefone`

### Task 3: Repositórios de tenants, contatos e mensagens

**Files:**
- Create: `src/tenants/repo.ts`, `src/contacts/repo.ts`, `src/messages/repo.ts`
- Test: `tests/tenants/repo.test.ts`, `tests/contacts/repo.test.ts`, `tests/messages/repo.test.ts`

**Interfaces:**
- Consumes: `encrypt/decrypt` (Task 2), `startTestDb` (Task 1).
- Produces:
  - `type AppType = 'nham' | 'habitae' | 'vision'`
  - `type Tenant = { id: string; name: string; appType: AppType; waPhoneNumberId: string; waWabaId: string; waAccessToken: string; appApiUrl: string; appApiKey: string; appWebhookSecret: string; faq: string; handoffPhone: string | null; aiDailyLimit: number; active: boolean }` (segredos já decriptados)
  - `createTenant(pool, key, input: Omit<Tenant,'id'>): Promise<Tenant>`; `getTenant(pool, key, id): Promise<Tenant | null>`; `getTenantByPhoneNumberId(pool, key, phoneNumberId): Promise<Tenant | null>`
  - `type Contact = { id; tenantId; phone; name: string | null; optedInAt: Date | null; lastInboundAt: Date | null; mode: 'bot' | 'human'; humanUntil: Date | null }`
  - `upsertContact(pool, tenantId, phone, name?): Promise<Contact>`; `markInbound(pool, contactId, at: Date): Promise<void>` (seta `last_inbound_at` e `opted_in_at` se nulo); `setHuman(pool, contactId, until: Date): Promise<void>`; `isWindowOpen(c: Contact, now: Date): boolean`; `isHuman(c: Contact, now: Date): boolean`
  - `insertMessage(pool, m: NewMessage): Promise<{ id: string; inserted: boolean }>` (`ON CONFLICT (wamid) DO NOTHING` → `inserted: false`); `updateStatusByWamid(pool, wamid, status, error?): Promise<boolean>`; `recentMessages(pool, contactId, limit = 10): Promise<Message[]>` (ordem cronológica)

- [ ] **Step 1: Testes que falham**
  - Tenant criado é lido com segredos em claro; no banco, `wa_access_token` não contém o texto original.
  - `getTenantByPhoneNumberId('inexistente')` → `null`.
  - `upsertContact` duas vezes com o mesmo telefone retorna o mesmo `id`.
  - `isWindowOpen`: `lastInboundAt` há 23h59 → true; há 24h01 → false; `null` → false.
  - `isHuman`: `mode='human'` e `humanUntil` no futuro → true; `humanUntil` no passado → false.
  - `insertMessage` com `wamid` repetido → `inserted: false`; `updateStatusByWamid('desconhecido')` → `false`.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar** com SQL parametrizado; mapear snake_case → camelCase.
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: repositórios de tenants, contatos e mensagens`

### Task 4: Canal WhatsApp

**Files:**
- Create: `src/channels/channel.ts`, `src/channels/whatsapp.ts`
- Test: `tests/channels/whatsapp.test.ts` (fixtures em `tests/fixtures/meta/*.json`)

**Interfaces:**
- Consumes: `verifySha256` (Task 2), `normalizePhone` (Task 2).
- Produces:
  - `type SendResult = { ok: true; wamid: string } | { ok: false; permanent: boolean; error: string }`
  - `interface Channel { sendText(creds: WaCreds, to: string, body: string): Promise<SendResult>; sendTemplate(creds: WaCreds, to: string, name: string, language: string, params: string[]): Promise<SendResult> }` com `WaCreds = { phoneNumberId: string; accessToken: string }`
  - `createWhatsAppChannel(opts: { graphVersion: string; fetch?: typeof fetch }): Channel`
  - `verifyMetaSignature(rawBody: Buffer, appSecret: string, header?: string): boolean`
  - `parseWebhook(body: unknown): WebhookItem[]` com `WebhookItem = { kind: 'message'; phoneNumberId; from: string /* E.164 */; wamid; name: string | null; text: string | null; type: string; timestamp: Date } | { kind: 'status'; phoneNumberId; wamid; status: 'sent'|'delivered'|'read'|'failed'; error: string | null }`

- [ ] **Step 1: Testes que falham** (com `fetch` falso)
  - `sendText` faz POST em `https://graph.facebook.com/v23.0/<phoneNumberId>/messages` com `Authorization: Bearer <token>` e body `{ messaging_product: 'whatsapp', to: '5511999999999', type: 'text', text: { body } }` (sem `+`); resposta `{ messages: [{ id: 'wamid.X' }] }` → `{ ok: true, wamid: 'wamid.X' }`.
  - `sendTemplate` envia `components: [{ type: 'body', parameters: params.map(t => ({ type: 'text', text: t })) }]`.
  - HTTP 500 ou erro de rede → `permanent: false`; erro com `error.code` 190 (token), 131026 (número inválido) ou 132001 (template inexistente) → `permanent: true`.
  - `parseWebhook` de fixture com 2 mensagens e 1 status em `entry[0].changes[0].value` → 3 itens; `from` vira `+55...`; mensagem de áudio → `text: null, type: 'audio'`; corpo sem `entry` → `[]`.
  - `verifyMetaSignature` aceita assinatura correta do corpo cru, rejeita alterada.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar.** Percorrer todas as `entry[]` e `changes[]`.
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: canal WhatsApp Cloud API`

### Task 5: Fila e servidor base

**Files:**
- Create: `src/queue.ts`, `src/server.ts`
- Test: `tests/server.test.ts`

**Interfaces:**
- Produces: `QUEUES = { notify: 'notify', inbound: 'inbound' } as const`; `createQueue(url: string): Promise<PgBoss>` (cria as filas com `retryLimit: 5, retryBackoff: true`); `type Deps = { pool; config: Config; boss: PgBoss; channel: Channel; ai: AiClient; now: () => Date }` (crie aqui `src/ai/types.ts` com `ToolDef`, `ChatTurn`, `AiResult` e `AiClient` exatamente como descritos na Task 9; a Task 9 só implementa); `buildServer(deps: Deps): FastifyInstance` com `GET /health` → `{ ok: true }` e parser que guarda o corpo cru em `request.rawBody` (Buffer).

- [ ] **Step 1: Teste que falha** — `buildServer(...).inject({ url: '/health' })` → 200 `{ ok: true }`; uma rota de teste registrada recebe `rawBody` igual aos bytes enviados.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: servidor Fastify e fila pg-boss`

### Task 6: Ingest — `POST /events`

**Files:**
- Create: `src/ingest/routes.ts`; Modify: `src/server.ts` (registrar)
- Test: `tests/ingest/routes.test.ts`

**Interfaces:**
- Consumes: `getTenant`, `verifySha256`, `normalizePhone`, `QUEUES.notify`.
- Produces: job `notify` com dados `{ eventRowId: string }`. Tipos de evento aceitos por `appType` (constante `EVENT_TYPES` exportada):
  - `nham`: `order.confirmed`, `order.dispatched`, `order.delivered`
  - `habitae`: `delivery.scheduled`, `delivery.arriving`, `delivery.completed`
  - `vision`: `camera.alert`, `camera.offline`

- [ ] **Step 1: Testes que falham**
  - Header `X-Techbriff-Tenant` desconhecido ou tenant inativo → 401; assinatura errada → 401.
  - Body sem `eventId`, telefone inválido ou `type` fora de `EVENT_TYPES[appType]` → 422.
  - Evento válido → 202, uma linha em `events` com `phone` normalizado no payload, um job `notify`.
  - Mesmo `eventId` de novo → 202, continua 1 linha e 1 job.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar** com zod; `INSERT ... ON CONFLICT (tenant_id, event_id) DO NOTHING RETURNING id` e só enfileirar se retornou linha.
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: endpoint de eventos dos apps`

### Task 7: Notifier

**Files:**
- Create: `src/notifier/render.ts`, `src/notifier/worker.ts`
- Test: `tests/notifier/render.test.ts`, `tests/notifier/worker.test.ts`

**Interfaces:**
- Consumes: repos (Task 3), `Channel` (Task 4), job `notify`.
- Produces:
  - `type TemplateRow = { eventType; waTemplateName; language; variables: string[] /* caminhos no payload, ex. 'data.orderNumber' */; fallbackText: string /* usa {{data.orderNumber}} */ }`
  - `renderTemplateParams(t: TemplateRow, payload: object): string[]` — lança `MissingVariableError(path)` se faltar
  - `renderFallback(t: TemplateRow, payload: object): string` — mesma regra
  - `handleNotify(deps: Deps, job: { eventRowId: string }): Promise<void>` — lança `TemporaryError` para o pg-boss refazer; erros permanentes marcam `events.status='failed'` e retornam normalmente.

- [ ] **Step 1: Testes que falham**
  - `renderTemplateParams` com `variables: ['data.orderNumber','data.eta']` → `['123','20 min']`; caminho ausente → `MissingVariableError` com o caminho na mensagem.
  - `handleNotify`, contato sem opt-in → `events.status='skipped'`, nada enviado.
  - Janela aberta → `channel.sendText` com fallback renderizado; janela fechada → `sendTemplate`; ambos gravam `messages` (`direction='out'`, `wamid`, `event_id`) e `events.status='sent'`.
  - Sem template cadastrado para o tipo → `failed` com erro `template_not_configured`.
  - Variável faltando → `failed`, canal não chamado.
  - Canal retorna `permanent: true` (ex. código 190) → `failed` com o erro; `permanent: false` → lança `TemporaryError`.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: notifier de avisos automáticos`

### Task 8: Webhook da Meta

**Files:**
- Create: `src/webhooks/routes.ts`; Modify: `src/server.ts`
- Test: `tests/webhooks/routes.test.ts`

**Interfaces:**
- Consumes: `verifyMetaSignature`, `parseWebhook`, `getTenantByPhoneNumberId`, `upsertContact`, `markInbound`, `insertMessage`, `updateStatusByWamid`.
- Produces: job `inbound` com `{ tenantId: string; contactId: string; messageId: string }`, enviado com `singletonKey: contactId` e `singletonNextSlot: true` para serializar por contato.

- [ ] **Step 1: Testes que falham**
  - `GET /webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=<certo>&hub.challenge=42` → 200 `42`; token errado → 403.
  - `POST` com assinatura inválida → 401.
  - Fixture com 2 mensagens + 1 status → 200; 2 linhas `direction='in'`, 2 jobs `inbound`, status atualizado; status de `wamid` desconhecido → 200 sem erro.
  - Mesma mensagem (mesmo `wamid`) reenviada pela Meta → nenhum job novo.
  - `phone_number_id` sem tenant → ignorado, 200.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar** (responder 200 só depois de gravar e enfileirar; trabalho pesado fica no worker).
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: webhook do WhatsApp`

### Task 9: Cliente Gemini

**Files:**
- Create: `src/ai/gemini.ts`
- Test: `tests/ai/gemini.test.ts`

**Interfaces:**
- Produces:
  - `type ToolDef = { name: string; description: string; parameters: object /* JSON Schema */; run(args: Record<string, unknown>): Promise<unknown> }`
  - `type ChatTurn = { role: 'user' | 'model'; text: string }`
  - `type AiResult = { ok: true; text: string; toolCalls: { name: string; args: unknown; result: unknown }[]; tokensIn: number; tokensOut: number } | { ok: false; error: string }`
  - `interface AiClient { chat(input: { system: string; history: ChatTurn[]; tools: ToolDef[] }): Promise<AiResult> }`
  - `createGeminiClient(opts: { apiKey; model; generate?: GenerateFn; sleep?: (ms) => Promise<void> }): AiClient` — `generate` injetável para teste (padrão: `GoogleGenAI.models.generateContent`).

- [ ] **Step 1: Testes que falham** (com `generate` falso)
  - Resposta com `functionCall` → executa `tool.run`, devolve `functionResponse`, segunda resposta texto → `ok: true` com `toolCalls` de 1 item.
  - Modelo pedindo ferramentas 4 vezes seguidas → para na 3ª rodada com `ok: false, error: 'max_tool_rounds'`.
  - Erro 429 duas vezes e sucesso na terceira → `ok: true`, `sleep` chamado 2 vezes com valores crescentes; 429 três vezes → `ok: false`.
  - Chamada que demora mais de 10 s → conta como falha e entra no retry.
  - `tool.run` que lança → modelo recebe `{ erro: 'indisponivel' }`, não exceção.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar** com `AbortSignal.timeout(10_000)`; backoff `500 * 2**tentativa` ms.
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: cliente Gemini com function calling`

### Task 10: Ferramentas, prompts e worker de conversa

**Files:**
- Create: `src/tools/appClient.ts`, `src/tools/index.ts`, `src/conversation/prompt.ts`, `src/conversation/limits.ts`, `src/conversation/worker.ts`
- Test: `tests/tools/index.test.ts`, `tests/conversation/limits.test.ts`, `tests/conversation/worker.test.ts`

**Interfaces:**
- Consumes: `AiClient`, `ToolDef` (Task 9), repos (Task 3), `Channel` (Task 4), job `inbound` (Task 8).
- Produces:
  - `appGet(tenant: Tenant, path: string, query: Record<string,string>, fetchFn?): Promise<unknown>` — `Authorization: Bearer <appApiKey>`, timeout 5 s, lança em não-2xx.
  - `buildTools(tenant: Tenant, contact: Contact, onHandoff: (motivo: string) => void, fetchFn?): ToolDef[]` — por `appType`: nham → `consultarPedidos` (`GET /bot/orders?phone=`), `consultarInfoRestaurante` (`GET /bot/info`); habitae → `consultarEntregas` (`GET /bot/deliveries?phone=`); vision → `consultarAlertas` (`GET /bot/alerts?phone=`); todos → `transferirParaHumano({ motivo })`. Nenhum schema de parâmetro aceita telefone.
  - `buildSystemPrompt(tenant: Tenant): string` — inclui o FAQ e a regra: nunca afirmar status de pedido, entrega ou câmera sem resultado de ferramenta; se a ferramenta retornar `indisponivel`, dizer que não conseguiu consultar agora.
  - `checkLimits(pool, tenant, contact, now): Promise<'ok' | 'tenant_limit' | 'phone_limit'>` — incrementa `ai_usage` só quando `'ok'`.
  - `handleInbound(deps: Deps, job: { tenantId; contactId; messageId }): Promise<void>`

- [ ] **Step 1: Testes que falham**
  - `buildTools` para nham: nomes exatamente `['consultarPedidos','consultarInfoRestaurante','transferirParaHumano']`; `consultarPedidos.run({ phone: '+5500000000000' })` chama a URL com o telefone **do contato**, ignorando o argumento.
  - `checkLimits`: 500ª chamada do dia → `ok`, 501ª → `tenant_limit`; 21ª mensagem de entrada do mesmo telefone na última hora → `phone_limit`.
  - `handleInbound`, contato em modo humano vigente → nada enviado, IA não chamada.
  - Mensagem de áudio → envia o texto fixo de mídia, IA não chamada.
  - IA `ok` → `sendText` com o texto, `messages` (`out`) e `ai_logs` gravados; histórico passado à IA tem no máximo 10 mensagens em ordem cronológica.
  - IA chama `transferirParaHumano` → `setHuman` até agora + 12 h e `sendText` para `handoffPhone` contendo o telefone do cliente e o motivo.
  - IA `ok: false` ou `tenant_limit` → envia `Já vou verificar e te respondo em instantes.` e faz handoff; `phone_limit` → um aviso só por hora, depois silêncio.
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Rodar** — PASS.
- [ ] **Step 5: Commit** `feat: conversa com IA, ferramentas e handoff`

### Task 11: Admin, entrada da aplicação e retenção

**Files:**
- Create: `src/admin/routes.ts`, `src/index.ts`; Modify: `src/server.ts`, `README.md`
- Test: `tests/admin/routes.test.ts`, `tests/e2e/flow.test.ts`

**Interfaces:**
- Consumes: tudo acima.
- Produces (todas com `Authorization: Bearer <ADMIN_TOKEN>`, senão 401): `POST /admin/tenants` (body = `Omit<Tenant,'id'>`, retorna sem segredos); `PUT /admin/tenants/:id/templates/:eventType` (body = `TemplateRow` sem `eventType`); `GET /admin/failures?tenantId=` (eventos `failed` e mensagens `failed`, mais recentes primeiro, 50 itens). `index.ts`: `migrate`, `createQueue`, `boss.work(QUEUES.notify, handleNotify)`, `boss.work(QUEUES.inbound, handleInbound)`, `boss.schedule('retention', '0 3 * * *')` que apaga `messages` e `ai_logs` com mais de 180 dias, e `listen({ port, host: '0.0.0.0' })`.

- [ ] **Step 1: Testes que falham**
  - Admin sem token → 401; criar tenant → 201 sem `waAccessToken` na resposta; `GET /admin/failures` lista um evento `failed` criado no teste.
  - Job de retenção apaga mensagem de 181 dias e mantém a de 179.
  - `e2e/flow.test.ts` (Postgres real, canal e Gemini falsos): cadastra tenant nham + template → `POST /events` `order.dispatched` → processa fila → `sendTemplate` chamado; depois webhook com "cadê meu pedido?" → processa fila → IA recebe ferramentas de nham, `sendText` responde; um segundo `POST /events` agora sai como `sendText` (janela aberta).
- [ ] **Step 2: Rodar** — FAIL.
- [ ] **Step 3: Implementar**; README com variáveis de ambiente, `npm run migrate`, configuração do webhook na Meta (URL `/webhooks/whatsapp`, verify token) e contrato dos apps (link para a spec §5).
- [ ] **Step 4: Rodar** `npm test` e `npm run build` — tudo PASS, build sem erros.
- [ ] **Step 5: Commit** `feat: admin, bootstrap e retenção`
