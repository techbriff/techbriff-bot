import type { Deps } from '../server.js';
import { getTenant, type Tenant } from '../tenants/repo.js';
import { getContact, isHuman, setHuman, recipient, type Contact } from '../contacts/repo.js';
import { getMessage, insertMessage, recentMessages } from '../messages/repo.js';
import { buildTools } from '../tools/index.js';
import { buildSystemPrompt } from './prompt.js';
import { checkLimits } from './limits.js';
import type { ChatTurn } from '../ai/types.js';

export const FALLBACK_TEXT = 'Já vou verificar e te respondo em instantes.';
export const MEDIA_TEXT = 'Por enquanto eu só consigo ler mensagens de texto. Pode escrever sua dúvida?';
export const PHONE_LIMIT_TEXT = 'Recebi muitas mensagens seguidas. Aguarde um pouquinho que já te respondemos.';
const HUMAN_MS = 12 * 3600_000;

async function reply(deps: Deps, tenant: Tenant, contact: Contact, body: string) {
  const res = await deps.channel.sendText({ phoneNumberId: tenant.waPhoneNumberId, accessToken: tenant.waAccessToken }, recipient(contact), body);
  await insertMessage(deps.pool, {
    tenantId: tenant.id, contactId: contact.id, direction: 'out', kind: 'text', body,
    wamid: res.ok ? res.wamid : null, status: res.ok ? 'sent' : 'failed', error: res.ok ? null : res.error,
  });
}

async function handoff(deps: Deps, tenant: Tenant, contact: Contact, motivo: string) {
  await setHuman(deps.pool, contact.id, new Date(deps.now().getTime() + HUMAN_MS));
  if (!tenant.handoffPhone) return;
  const who = contact.name ? `${contact.name} (${contact.phone})` : contact.phone;
  const res = await deps.channel.sendText(
    { phoneNumberId: tenant.waPhoneNumberId, accessToken: tenant.waAccessToken },
    tenant.handoffPhone,
    `Atendimento humano: o cliente ${who} precisa de ajuda. Motivo: ${motivo}. O bot fica pausado para ele por 12 horas.`,
  );
  if (!res.ok) console.error('[handoff] falha ao avisar atendente', tenant.id, res.error);
}

function toHistory(msgs: { direction: 'in' | 'out'; body: string | null }[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const m of msgs) {
    if (!m.body) continue;
    const role = m.direction === 'in' ? 'user' : 'model';
    if (!out.length && role === 'model') continue;
    const last = out.at(-1);
    if (last && last.role === role) last.text += '\n' + m.body;
    else out.push({ role, text: m.body });
  }
  return out;
}

export async function handleInbound(deps: Deps, job: { tenantId: string; contactId: string; messageId: string }): Promise<void> {
  const now = deps.now();
  const tenant = await getTenant(deps.pool, deps.config.encryptionKey, job.tenantId);
  const contact = await getContact(deps.pool, job.contactId);
  const msg = await getMessage(deps.pool, job.messageId);
  if (!tenant || !tenant.active || !contact || !msg) return;
  if (isHuman(contact, now)) return;

  if (msg.type !== 'text' || !msg.body) return reply(deps, tenant, contact, MEDIA_TEXT);

  const limit = await checkLimits(deps.pool, tenant, contact, now);
  if (limit === 'phone_limit') {
    const r = await deps.pool.query(
      `UPDATE contacts SET phone_limit_notice_at = $2 WHERE id = $1
       AND (phone_limit_notice_at IS NULL OR phone_limit_notice_at < $3) RETURNING id`,
      [contact.id, now, new Date(now.getTime() - 3600_000)],
    );
    if (r.rowCount) await reply(deps, tenant, contact, PHONE_LIMIT_TEXT);
    return;
  }
  if (limit === 'tenant_limit') {
    await reply(deps, tenant, contact, FALLBACK_TEXT);
    return handoff(deps, tenant, contact, 'limite diário de respostas automáticas atingido');
  }

  let handoffReason: string | null = null;
  const tools = buildTools(tenant, contact, (m) => { handoffReason = m; });
  const history = toHistory(await recentMessages(deps.pool, contact.id, 10));
  const started = Date.now();
  const result = await deps.ai.chat({ system: buildSystemPrompt(tenant), history, tools });

  await deps.pool.query(
    'INSERT INTO ai_logs (message_id, model, tool_calls, tokens_in, tokens_out, latency_ms, error) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [msg.id, deps.ai.model, JSON.stringify(result.toolCalls), result.ok ? result.tokensIn : null,
      result.ok ? result.tokensOut : null, Date.now() - started, result.ok ? null : result.error],
  );

  if (!result.ok) {
    await reply(deps, tenant, contact, FALLBACK_TEXT);
    return handoff(deps, tenant, contact, 'o assistente automático não conseguiu responder');
  }
  await reply(deps, tenant, contact, result.text);
  if (handoffReason) await handoff(deps, tenant, contact, handoffReason);
}
