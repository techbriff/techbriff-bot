# Techbriff Bot — Design

Data: 2026-11-09
Status: aguardando revisão

## 1. Objetivo

Um único chatbot da Techbriff, com IA, que atende os clientes finais de todas as aplicações da empresa (nham!, Habitaê, Vision) pelo WhatsApp:

- envia **avisos automáticos** disparados pelos sistemas (pedido saiu, entrega chegando, alerta de câmera);
- **responde perguntas** dos clientes finais (horário, cardápio, status de pedido/entrega), consultando os sistemas quando necessário.

### Critérios de sucesso

- Um evento enviado por qualquer app vira mensagem no WhatsApp do cliente final em menos de 10 s (p95), sem duplicidade.
- Perguntas sobre status são respondidas com dados reais do app; a IA nunca afirma um status que não veio de uma ferramenta.
- Nenhum cliente final consegue obter dados de outro telefone.
- Quando a IA falha ou não sabe, a conversa vai para um humano do tenant — o cliente nunca fica sem resposta.
- Adicionar um novo app da Techbriff exige apenas: novo tipo de app (prompt + ferramentas) e os dois endpoints no app.

### Fora do escopo (v1)

- Executar ações pelo chat (fazer, cancelar ou remarcar pedido/entrega).
- Outros canais além do WhatsApp (a arquitetura permite, mas não serão implementados).
- Caixa de entrada própria para atendimento humano (v1 só notifica o tenant; ver §7).
- Mensagens de marketing.

## 2. Decisões

| Tema | Decisão |
|---|---|
| Canal | WhatsApp Cloud API oficial (Meta) |
| Números | Um número por cliente (tenant); bot multi-tenant |
| Onboarding do número | Techbriff como Tech Provider da Meta + Embedded Signup |
| Cobrança da Meta | Na conta (WABA) de cada tenant |
| Papel da IA | Tirar dúvidas + consultar dados (somente leitura) |
| Stack | Node.js + TypeScript, Fastify |
| IA | Gemini API (modelo Flash), com function calling |
| Banco | Postgres (Supabase) |
| Fila | pg-boss (no próprio Postgres, sem Redis) |
| Avisos | Templates/texto fixo, sem IA |

## 3. Arquitetura

```
nham! ─┐
Habitaê ┼─ POST /events ─▶  Techbriff Bot  ◀─▶ WhatsApp Cloud API ◀─▶ cliente final
Vision ─┘                    │      │
        ◀── GET /bot/... ────┘      ├─▶ Gemini
                                    └─▶ Postgres (dados + fila)
```

Os apps não conhecem WhatsApp nem Gemini: só enviam eventos e expõem endpoints de leitura.

### Módulos

| Módulo | Responsabilidade | Depende de |
|---|---|---|
| `tenants` | Cadastro do tenant: tipo de app, credenciais WhatsApp (token, `phone_number_id`, `waba_id`), URL e chave da API do app, FAQ, limites, contato para handoff | db |
| `ingest` | `POST /events`: valida HMAC, grava evento (idempotente), enfileira | tenants, db, fila |
| `notifier` | Worker: evento → mensagem (template ou texto livre) → `channels/whatsapp` | tenants, conversations, templates, channel |
| `conversation` | Worker: mensagem recebida → contexto → Gemini com ferramentas → resposta ou handoff | tenants, ai, tools, channel |
| `ai` | Wrapper do Gemini: chamada, loop de function calling, retries, limites | — |
| `tools` | Ferramentas por tipo de app; cada uma chama a API do app do tenant | tenants |
| `channels/whatsapp` | Único módulo que conhece a API da Meta: enviar texto/template, validar webhook, parsear mensagens e status | — |
| `admin` | Endpoints internos para cadastrar tenant, templates e FAQ; ver falhas | tenants, db |

Cada módulo expõe uma interface pequena e é testável isoladamente; `channels/whatsapp` implementa uma interface `Channel` para permitir outros canais no futuro.

## 4. Modelo de dados (Postgres)

- `tenants` — `id`, `name`, `app_type` (`nham` | `habitae` | `vision`), `wa_phone_number_id` (único), `wa_waba_id`, `wa_access_token` (criptografado), `app_api_url`, `app_api_key` (criptografado), `app_webhook_secret` (criptografado), `faq` (texto), `handoff_phone`, `ai_daily_limit`, `active`, timestamps.
- `contacts` — `id`, `tenant_id`, `phone` (E.164), `name`, `opted_in_at`, `last_inbound_at` (controle da janela de 24h), `mode` (`bot` | `human`), `human_until`. Único em (`tenant_id`, `phone`).
- `events` — `id`, `tenant_id`, `event_id` (do app), `type`, `payload` (jsonb), `status`, `created_at`. Único em (`tenant_id`, `event_id`).
- `messages` — `id`, `tenant_id`, `contact_id`, `direction` (`in` | `out`), `kind` (`text` | `template`), `body`, `template_name`, `wamid` (único), `status` (`queued` | `sent` | `delivered` | `read` | `failed`), `error`, `event_id` (nullable), timestamps.
- `templates` — `tenant_id`, `event_type`, `wa_template_name`, `language`, `variables` (mapeamento jsonb de campos do payload → variáveis), `fallback_text` (texto livre usado com janela aberta).
- `ai_logs` — `message_id`, `model`, `tool_calls` (jsonb), `tokens_in`, `tokens_out`, `latency_ms`, `error`.
- `ai_usage` — `tenant_id`, `day`, `calls` (para o limite diário).

Tokens e chaves são criptografados em repouso (AES-256-GCM, chave em variável de ambiente).

## 5. Contratos com os apps

### 5.1 App → Bot: `POST /events`

Headers: `X-Techbriff-Tenant: <tenantId>`, `X-Techbriff-Signature: sha256=<hmac do corpo com app_webhook_secret>`.

```json
{
  "eventId": "ord_123_dispatched",
  "type": "order.dispatched",
  "phone": "+5511999999999",
  "occurredAt": "2026-11-09T15:00:00Z",
  "optIn": true,
  "data": { "orderNumber": "123", "eta": "20 min" }
}
```

`optIn` (opcional): `true` quando o cliente aceitou receber avisos pelo WhatsApp no app (ex.: no checkout). Sem opt-in registrado — por esse campo ou por o cliente já ter mandado mensagem ao número — o aviso é ignorado.

Respostas: `202` aceito (inclusive duplicado), `401` assinatura inválida, `422` payload inválido.

Tipos iniciais:

| App | Eventos |
|---|---|
| nham! | `order.confirmed`, `order.dispatched`, `order.delivered` |
| Habitaê | `delivery.scheduled`, `delivery.arriving`, `delivery.completed` |
| Vision | `camera.alert`, `camera.offline` |

### 5.2 Bot → App: endpoints de leitura

Header: `Authorization: Bearer <app_api_key>`. Todos recebem o telefone do contato e **só retornam dados desse telefone**.

| App | Endpoint | Ferramenta Gemini |
|---|---|---|
| nham! | `GET /bot/orders?phone=` (últimos pedidos e status) | `consultarPedidos` |
| nham! | `GET /bot/info` (horário, cardápio resumido, taxa de entrega) | `consultarInfoRestaurante` |
| Habitaê | `GET /bot/deliveries?phone=` | `consultarEntregas` |
| Vision | `GET /bot/alerts?phone=` (alertas recentes e status das câmeras) | `consultarAlertas` |

Ferramenta comum a todos: `transferirParaHumano(motivo)`.

O telefone passado às ferramentas é sempre o do remetente, injetado pelo bot — nunca um argumento escolhido pelo modelo.

## 6. Fluxos

### 6.1 Aviso automático

1. App chama `POST /events`.
2. `ingest` valida HMAC e schema; insere em `events` (conflito em `event_id` → retorna `202` sem reprocessar); enfileira `notify`; responde `202`.
3. Worker `notifier` carrega tenant e contato (cria se não existir).
4. Sem opt-in → marca evento como `skipped`.
5. Janela de 24h aberta (`last_inbound_at` < 24h) → envia `fallback_text` como texto livre. Fechada → envia o template aprovado com variáveis.
6. Grava em `messages` com o `wamid`; webhooks de status da Meta atualizam `status`.

### 6.2 Pergunta do cliente

1. Meta chama `POST /webhooks/whatsapp`; `channels/whatsapp` valida `X-Hub-Signature-256`; o bot responde `200` imediatamente e enfileira `inbound`. Webhooks de status atualizam `messages`.
2. Worker identifica o tenant pelo `phone_number_id`, faz upsert do contato, atualiza `last_inbound_at`, grava a mensagem (idempotente por `wamid`). Uma mensagem recebida vale como opt-in.
3. Contato em modo `human` (e `human_until` no futuro) → não responde.
4. Checa limites (diário do tenant e por telefone). Excedido → resposta fixa + handoff.
5. Monta contexto: prompt base do `app_type` + FAQ do tenant + últimas 10 mensagens.
6. Chama o Gemini com as ferramentas do `app_type`; executa as chamadas de ferramenta (máx. 3 rodadas); obtém a resposta.
7. Envia a resposta como texto livre; grava `messages` e `ai_logs`.
8. Se `transferirParaHumano` foi chamada ou o cliente pediu humano → `mode = human` por 12 h e envia aviso ao `handoff_phone` do tenant.

Mensagens não textuais (áudio, imagem) na v1: resposta fixa pedindo texto.

### 6.3 Parar de receber avisos

Se a mensagem inteira (sem acento, caixa ou pontuação) for `parar`, `pare`, `sair`, `stop`, `descadastrar`, `parar avisos`, `cancelar avisos` ou "não quero (mais) receber avisos/mensagens", o contato ganha `opted_out_at`, recebe uma confirmação e a IA não é chamada. Isso vale antes do modo humano e da regra de rajadas. `receber avisos` desfaz. Com `opted_out_at` preenchido, o notifier pula o evento (`skipped`, `opt_out`), mesmo que o evento traga `optIn: true`. O bot continua respondendo às perguntas que o cliente fizer.

## 7. Atendimento humano (v1)

Handoff = o bot para de responder aquele contato por 12 h e manda ao `handoff_phone` do tenant um resumo ("Cliente +55… precisa de atendimento: <motivo>"). O atendente responde pelo app WhatsApp Business. Uma caixa de entrada própria fica para depois.

## 8. Erros e limites

- **Gemini 429/5xx/timeout (10 s):** até 2 retries com backoff exponencial; depois, resposta fixa ("Já vou verificar e te respondo em instantes") + handoff.
- **Limite por tenant:** `ai_daily_limit` chamadas/dia (padrão 500). **Por telefone:** 20 mensagens/hora; acima disso, ignora silenciosamente após um aviso.
- **Envio WhatsApp:** pg-boss com 5 tentativas e backoff exponencial para erros temporários; erros permanentes (número inválido, template rejeitado, token expirado) vão direto para `failed` e aparecem em `admin`.
- **API do app fora do ar ou erro:** ferramenta retorna `{ "erro": "indisponivel" }`; o prompt manda dizer que não conseguiu consultar, sem inventar.
- **Alucinação:** prompt proíbe afirmar status de pedido/entrega/câmera sem resultado de ferramenta; tudo registrado em `ai_logs`.
- **Segurança:** HMAC nos eventos, assinatura da Meta nos webhooks, telefone sempre injetado pelo bot nas ferramentas, segredos criptografados.
- **LGPD:** histórico mínimo enviado ao Gemini; em produção, plano pago do Gemini (o gratuito pode usar os dados para melhorar os modelos). Retenção de mensagens configurável (padrão 180 dias).

## 9. Testes

- **Unitários:** regra da janela de 24h e escolha template × texto livre; mapeamento de variáveis do template; validação de HMAC e de `X-Hub-Signature-256`; idempotência de eventos e mensagens; limites.
- **Integração:** Postgres real (container), Gemini e Meta simulados. Conversas roteirizadas: "cadê meu pedido", tentativa de ver o pedido de outro telefone, pedido de humano, Gemini retornando 429, API do app fora do ar — verificando ferramentas chamadas e mensagens enviadas.
- **Ponta a ponta:** número de teste da conta de desenvolvedor da Meta ligado a um nham! de homologação.

## 10. Hospedagem e custos

- Bot: um processo Node (API + workers) em hospedagem gratuita ou VPS barata; precisa de HTTPS público para os webhooks.
- Postgres: Supabase plano gratuito no início.
- Gemini: plano gratuito em desenvolvimento; pago em produção.
- WhatsApp: cobrado pela Meta na conta de cada tenant (templates de utilidade sempre; mensagens de atendimento após 1.000/mês por número).

## 11. Pré-requisitos externos

- Cadastro da Techbriff como Tech Provider na Meta e app com Embedded Signup.
- Templates de utilidade aprovados por tenant (ou modelos padrão replicados em cada WABA).
- Nos apps: implementar `POST` de eventos e os endpoints `GET /bot/...`.
