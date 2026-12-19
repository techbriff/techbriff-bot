import type { Deps } from '../server.js';
import { getTenant, type Tenant } from '../tenants/repo.js';
import { getContact, isHuman, setHuman, recipient, type Contact } from '../contacts/repo.js';
import { getMessage, insertMessage, recentMessages } from '../messages/repo.js';
import { buildTools } from '../tools/index.js';
import { buildSystemPrompt } from './prompt.js';
import { isPhoneLimited, consumeAiQuota } from './limits.js';
import { optCommand } from './optout.js';
import type { ChatTurn } from '../ai/types.js';
import type { SendResult } from '../channels/channel.js';

/** Erro de envio do WhatsApp. `permanent` indica que retentar não resolve (nº inválido, token expirado...). */
export class SendFailedError extends Error {
  readonly permanent: boolean;
  constructor(res: Extract<SendResult, { ok: false }>) {
    super(res.error);
    this.name = 'SendFailedError';
    this.permanent = res.permanent;
  }
}

export const FALLBACK_TEXT = 'Já vou verificar e te respondo em instantes.';
export const MEDIA_TEXT = 'Por enquanto eu só consigo ler mensagens de texto. Pode escrever sua dúvida?';
export const OPT_OUT_TEXT =
  'Pronto, você não vai mais receber avisos automáticos por aqui. Se mudar de ideia, mande RECEBER AVISOS.';
export const OPT_IN_TEXT = 'Combinado, você voltou a receber os avisos por aqui. Para parar, mande PARAR.';
export const PHONE_LIMIT_TEXT = 'Recebi muitas mensagens seguidas. Aguarde um pouquinho que já te respondemos.';
const HUMAN_MS = 12 * 3600_000;

type Ctx = { sent: boolean };

async function reply(deps: Deps, tenant: Tenant, contact: Contact, body: string, ctx?: Ctx): Promise<void> {
  const res = await deps.channel.sendText(
    { phoneNumberId: tenant.waPhoneNumberId, accessToken: tenant.waAccessToken },
    recipient(contact),
    body,
  );
  // Marcado só quando o envio de fato aconteceu: se o insert abaixo falhar, não retentamos (não duplicar).
  if (res.ok && ctx) ctx.sent = true;
  await insertMessage(deps.pool, {
    tenantId: tenant.id,
    contactId: contact.id,
    direction: 'out',
    kind: 'text',
    body,
    wamid: res.ok ? res.wamid : null,
    status: res.ok ? 'sent' : 'failed',
    error: res.ok ? null : res.error,
  });
  // Falha de envio não é silenciada: quem chamou decide (retry ou falha visível).
  if (!res.ok) throw new SendFailedError(res);
}

async function handoff(deps: Deps, tenant: Tenant, contact: Contact, motivo: string) {
  // Só pausa o bot se alguém foi de fato avisado; senão o cliente ficaria 12 h sem resposta.
  if (!tenant.handoffPhone) return;
  const ident = contact.phone ?? contact.bsuid ?? 'sem identificador';
  const who = contact.name ? `${contact.name} (${ident})` : ident;
  const res = await deps.channel.sendText(
    { phoneNumberId: tenant.waPhoneNumberId, accessToken: tenant.waAccessToken },
    tenant.handoffPhone,
    `Atendimento humano: o cliente ${who} precisa de ajuda. Motivo: ${motivo}. O bot fica pausado para ele por 12 horas.`,
  );
  if (res.ok) {
    await setHuman(deps.pool, contact.id, new Date(deps.now().getTime() + HUMAN_MS));
    return;
  }
  await deps.pool.query(
    `INSERT INTO events (tenant_id, event_id, type, payload, status, error)
     VALUES ($1, $2, 'handoff.alert', $3, 'failed', $4) ON CONFLICT (tenant_id, event_id) DO NOTHING`,
    [tenant.id, `handoff:${contact.id}:${deps.now().getTime()}`, { phone: contact.phone, motivo }, res.error],
  );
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

export async function handleInbound(
  deps: Deps,
  job: { tenantId: string; contactId: string; messageId: string },
): Promise<void> {
  const now = deps.now();
  const tenant = await getTenant(deps.pool, deps.config.encryptionKey, job.tenantId);
  const contact = await getContact(deps.pool, job.contactId);
  const msg = await getMessage(deps.pool, job.messageId);
  if (!tenant || !tenant.active || !contact || !msg) return;

  // Parar/voltar vale sempre: antes do atendimento humano e da regra de rajadas.
  const cmd = msg.type === 'text' ? optCommand(msg.body) : null;
  if (cmd) {
    if (cmd === 'out') {
      await deps.pool.query('UPDATE contacts SET opted_out_at = COALESCE(opted_out_at, $2) WHERE id = $1', [
        contact.id,
        now,
      ]);
    } else {
      await deps.pool.query('UPDATE contacts SET opted_out_at = NULL WHERE id = $1', [contact.id]);
    }
    const claimed = await deps.pool.query(
      'UPDATE messages SET handled_at = now() WHERE id = $1 AND handled_at IS NULL RETURNING id',
      [msg.id],
    );
    if (claimed.rowCount) {
      try {
        await reply(deps, tenant, contact, cmd === 'out' ? OPT_OUT_TEXT : OPT_IN_TEXT);
      } catch (e) {
        // A mudança de opt-out/opt-in já foi gravada; a confirmação é best-effort.
        // A falha fica registrada (mensagem out com status='failed') e o sweeper
        // libera o claim para uma nova tentativa.
        console.error('[inbound] falha ao confirmar opt-out/opt-in', msg.id, e);
      }
    }
    return;
  }

  if (isHuman(contact, now)) return;

  // Rajada: se já chegou mensagem mais nova, o job dela responde tudo de uma vez.
  // "Mais nova" usa (created_at, id): o timestamp da Meta tem precisão de
  // segundos, então duas mensagens no mesmo segundo desempatam pelo id (R7).
  const newer = await deps.pool.query(
    "SELECT 1 FROM messages WHERE contact_id=$1 AND direction='in' AND (created_at > $2 OR (created_at = $2 AND id > $3)) LIMIT 1",
    [contact.id, msg.createdAt, msg.id],
  );
  if (newer.rowCount) return;

  // Idempotência: cada mensagem recebida é respondida no máximo uma vez.
  const claim = await deps.pool.query(
    'UPDATE messages SET handled_at = now() WHERE id = $1 AND handled_at IS NULL RETURNING id',
    [msg.id],
  );
  if (!claim.rowCount) return;

  const ctx: Ctx = { sent: false };
  try {
    await respond(deps, tenant, contact, msg, now, ctx);
  } catch (e) {
    if (e instanceof SendFailedError && e.permanent) {
      // Erro permanente (número inválido, token expirado): retentar não resolve.
      // A falha já está registrada (mensagem out com status='failed', visível em
      // /admin/failures). Mantém o claim para não gastar cota/IA à toa no retry.
      console.error('[inbound] envio falhou (permanente); sem retry', msg.id, e.message);
      return;
    }
    if (!ctx.sent) {
      await deps.pool.query('UPDATE messages SET handled_at = NULL WHERE id = $1', [msg.id]).catch(() => {});
      throw e;
    }
    console.error('[inbound] erro depois de responder; sem retry para não duplicar', msg.id, e);
  }
}

async function respond(
  deps: Deps,
  tenant: Tenant,
  contact: Contact,
  msg: NonNullable<Awaited<ReturnType<typeof getMessage>>>,
  now: Date,
  ctx: Ctx,
): Promise<void> {
  if (await isPhoneLimited(deps.pool, contact, now)) {
    const r = await deps.pool.query(
      `UPDATE contacts SET phone_limit_notice_at = $2 WHERE id = $1
       AND (phone_limit_notice_at IS NULL OR phone_limit_notice_at < $3) RETURNING id`,
      [contact.id, now, new Date(now.getTime() - 3600_000)],
    );
    if (r.rowCount) await reply(deps, tenant, contact, PHONE_LIMIT_TEXT, ctx);
    return;
  }
  if (msg.type !== 'text' || !msg.body) return reply(deps, tenant, contact, MEDIA_TEXT, ctx);
  if (!(await consumeAiQuota(deps.pool, tenant, now))) {
    await reply(deps, tenant, contact, FALLBACK_TEXT, ctx);
    return handoff(deps, tenant, contact, 'limite diário de respostas automáticas atingido');
  }

  let handoffReason: string | null = null;
  const tools = buildTools(tenant, contact, (m) => {
    handoffReason = m;
  });
  const history = toHistory(await recentMessages(deps.pool, contact.id, 10));
  const started = Date.now();
  const result = await deps.ai.chat({ system: buildSystemPrompt(tenant), history, tools });

  await deps.pool.query(
    'INSERT INTO ai_logs (message_id, model, tool_calls, tokens_in, tokens_out, latency_ms, error) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [
      msg.id,
      deps.ai.model,
      JSON.stringify(result.toolCalls),
      result.ok ? result.tokensIn : null,
      result.ok ? result.tokensOut : null,
      Date.now() - started,
      result.ok ? null : result.error,
    ],
  );

  if (!result.ok) {
    await reply(deps, tenant, contact, FALLBACK_TEXT, ctx);
    return handoff(deps, tenant, contact, 'o assistente automático não conseguiu responder');
  }
  await reply(deps, tenant, contact, result.text, ctx);
  if (handoffReason) await handoff(deps, tenant, contact, handoffReason);
}
