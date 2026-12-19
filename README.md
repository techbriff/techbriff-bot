# techbriff-bot

Chatbot com IA da Techbriff no WhatsApp para os apps nham!, Habitaê e Vision. Envia avisos automáticos disparados pelos apps e responde dúvidas dos clientes finais com Gemini.

- Spec: [`docs/superpowers/specs/2026-11-09-techbriff-bot-design.md`](docs/superpowers/specs/2026-11-09-techbriff-bot-design.md)
- Plano: [`docs/superpowers/plans/2026-11-09-techbriff-bot.md`](docs/superpowers/plans/2026-11-09-techbriff-bot.md)

## Rodando

Requisitos: Node 22+ e Postgres 14+.

```bash
cp .env.example .env        # preencha as variáveis
npm install
npm run build
npm run migrate             # aplica as migrations (o start também aplica)
npm start
```

Em desenvolvimento: `npm run dev`.

### Variáveis de ambiente

| Variável | Uso |
|---|---|
| `PORT` | Porta HTTP (padrão 3000) |
| `DATABASE_URL` | Postgres (dados + fila pg-boss) |
| `ENCRYPTION_KEY` | 32 bytes em base64; criptografa tokens e chaves dos tenants |
| `META_APP_SECRET` | App secret do app da Meta (valida `X-Hub-Signature-256`) |
| `META_VERIFY_TOKEN` | Token escolhido por você para a verificação do webhook |
| `WA_GRAPH_VERSION` | Versão da Graph API (padrão `v25.0`) |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Chave e modelo do Gemini (use um modelo Flash) |
| `ADMIN_TOKEN` | Token das rotas `/admin` |
| `ALERT_WEBHOOK_URL` | (opcional) URL que recebe o resumo diário de falhas (08:00, America/Sao_Paulo) via POST JSON `{text, ...digest}`; vazio = digest só é logado, nada é enviado. O resumo lista eventos `failed`, mensagens `failed`, handoffs falhados, erros de IA e tenants sem `handoffPhone`. Pode ser disparado manualmente com `POST /admin/digest/run` |

O digest de falhas é enviado uma vez por dia às 08:00 (America/Sao_Paulo) e só dispara quando há falhas nas últimas 24h ou tenants sem telefone de handoff com erros de IA; sem `ALERT_WEBHOOK_URL` ele apenas é registrado no log.

## Hospedagem no Render

O repositório tem um `render.yaml`. No Render: New → Blueprint → escolha este repositório. O Render gera `ENCRYPTION_KEY` e `ADMIN_TOKEN` sozinho e pede o resto:

- `DATABASE_URL`: string de conexão do Supabase (Project Settings → Database → Connection string, modo **Session pooler**, porta 5432), com `?uselibpqcompat=true&sslmode=require` no final (com só `sslmode=require` o driver `pg` exige verificar o certificado do Supabase e a conexão falha).
- `META_APP_SECRET`: App Settings → Básico → Chave secreta do app.
- `META_VERIFY_TOKEN`: qualquer texto que você inventar; o mesmo vai na tela de webhook da Meta.
- `GEMINI_API_KEY` e `GEMINI_MODEL` (um modelo Flash disponível no plano gratuito).

No plano gratuito o serviço dorme após 15 min sem tráfego e leva cerca de 1 min para acordar; a Meta reenvia o webhook, então a primeira resposta só demora mais.

## Configurando a Meta

1. No app da Meta, produto WhatsApp → Configuration → Webhook:
   - Callback URL: `https://SEU_HOST/webhooks/whatsapp`
   - Verify token: o valor de `META_VERIFY_TOKEN`
   - Assine o campo `messages`.
2. Cadastre o tenant com o `phone_number_id`, o `waba_id` e o token do número dele (veja abaixo).
3. Crie e aprove na WABA do tenant os templates de utilidade usados nos avisos.

## Administração

Todas as rotas exigem `Authorization: Bearer $ADMIN_TOKEN`.

```bash
# cadastrar tenant (segredos não voltam na resposta)
curl -X POST $HOST/admin/tenants -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{
  "name": "Pizzaria do Zé", "appType": "nham",
  "waPhoneNumberId": "123", "waWabaId": "456", "waAccessToken": "EAAG...",
  "appApiUrl": "https://pizzaria.nham.app/api", "appApiKey": "...", "appWebhookSecret": "no mínimo 16 caracteres",
  "faq": "Abrimos de terça a domingo, das 18h às 23h.", "handoffPhone": "+5511999998888"
}'

# template de um evento (variables = caminhos no payload do evento)
curl -X PUT $HOST/admin/tenants/$TENANT_ID/templates/order.dispatched -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{
  "waTemplateName": "pedido_saiu", "language": "pt_BR",
  "variables": ["data.orderNumber", "data.eta"],
  "fallbackText": "Seu pedido {{data.orderNumber}} saiu! Chega em {{data.eta}}."
}'

# falhas recentes
curl "$HOST/admin/failures?tenantId=$TENANT_ID" -H "Authorization: Bearer $ADMIN_TOKEN"
```

`fallbackText` é enviado como texto livre quando o cliente falou com o número nas últimas 24 h (mais barato); fora disso vai o template.

## Integração dos apps

Contrato completo na spec, seção 5. Resumo:

- **Eventos** → `POST /events` com headers `X-Techbriff-Tenant: <tenantId>` e `X-Techbriff-Signature: sha256=<HMAC-SHA256 do corpo com appWebhookSecret>`. Corpo: `{ eventId, type, phone, data, optIn? }`. Mande `optIn: true` quando o cliente aceitou receber avisos no app (ex.: checkbox no checkout); sem opt-in o aviso é ignorado. O cliente pode mandar **PARAR** no WhatsApp a qualquer momento para deixar de receber avisos (e **RECEBER AVISOS** para voltar); isso vale mesmo que o app envie `optIn: true` depois.
- **Consultas** → o app expõe `GET /bot/...` (só leitura, `Authorization: Bearer <appApiKey>`), sempre filtrando pelo `phone` recebido.

## Testes

Precisam de um Postgres acessível em `TEST_DATABASE_URL` (padrão `postgres://postgres:postgres@localhost:5432/postgres`); cada arquivo de teste cria e apaga seu próprio banco.

```bash
npm test
```
