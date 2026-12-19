import type { Channel, SendResult, WaCreds } from './channel.js';
import { verifySha256 } from '../lib/hmac.js';
import { normalizePhone } from '../lib/phone.js';

// Limites de envio da Meta: tentar de novo mais tarde resolve. Qualquer outro 4xx é definitivo.
const THROTTLE_CODES = new Set([4, 80007, 130429, 131056]);

export function createWhatsAppChannel(opts: { graphVersion: string; fetch?: typeof fetch }): Channel {
  const f = opts.fetch ?? fetch;

  async function post(creds: WaCreds, payload: object): Promise<SendResult> {
    let res: Response;
    try {
      res = await f(`https://graph.facebook.com/${opts.graphVersion}/${creds.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${creds.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      return { ok: false, permanent: false, error: `network: ${(e as Error).message}` };
    }
    const body: any = await res.json().catch(() => ({}));
    if (res.ok && body?.messages?.[0]?.id) return { ok: true, wamid: body.messages[0].id };
    const code = Number(body?.error?.code);
    const msg = `meta ${res.status} code ${Number.isFinite(code) ? code : '?'}: ${body?.error?.message ?? 'erro desconhecido'}`;
    const permanent =
      code === 190 || (res.status >= 400 && res.status < 500 && res.status !== 429 && !THROTTLE_CODES.has(code));
    return { ok: false, permanent, error: msg };
  }

  // Telefone vai em `to`; BSUID (sem telefone) vai em `recipient`.
  const dest = (id: string) =>
    isBsuid(id) ? { recipient_type: 'individual', recipient: id } : { to: id.replace(/^\+/, '') };

  return {
    sendText: (creds, phone, body) => post(creds, { ...dest(phone), type: 'text', text: { body } }),
    sendTemplate: (creds, phone, name, language, params) =>
      post(creds, {
        ...dest(phone),
        type: 'template',
        template: {
          name,
          language: { code: language },
          components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
        },
      }),
  };
}

/** BSUID: código do país + ponto + até 128 alfanuméricos (ex.: BR.13491208655302741918). */
export function isBsuid(id: string): boolean {
  return /^[A-Z]{2}(\.ENT)?\.[A-Za-z0-9]{1,128}$/.test(id);
}

export function verifyMetaSignature(rawBody: Buffer, appSecret: string, header?: string): boolean {
  return verifySha256(rawBody, appSecret, header);
}

export type WebhookItem =
  | {
      kind: 'message';
      phoneNumberId: string;
      from: string | null;
      waId: string | null;
      bsuid: string | null;
      wamid: string;
      name: string | null;
      text: string | null;
      type: string;
      timestamp: Date;
    }
  | {
      kind: 'status';
      phoneNumberId: string;
      wamid: string;
      status: 'sent' | 'delivered' | 'read' | 'failed';
      error: string | null;
    };

const STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);
const IGNORED_TYPES = new Set(['reaction', 'system', 'unsupported', 'ephemeral', 'request_welcome']);

function textOf(m: any): string | null {
  if (m.type === 'text') return m.text?.body ?? null;
  if (m.type === 'button') return m.button?.text ?? null;
  if (m.type === 'interactive') return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null;
  return null;
}

export function parseWebhook(body: unknown): WebhookItem[] {
  const out: WebhookItem[] = [];
  const entries = (body as any)?.entry;
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      const pnid = v?.metadata?.phone_number_id;
      if (!pnid) continue;
      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) {
        if (c?.wa_id) names.set(c.wa_id, c.profile?.name ?? null);
        if (c?.user_id) names.set(c.user_id, c.profile?.name ?? null);
      }
      for (const m of v.messages ?? []) {
        if (IGNORED_TYPES.has(m?.type)) continue;
        const from = m?.from ? normalizePhone(String(m.from)) : null;
        const bsuidRaw = m?.from_user_id ? String(m.from_user_id) : null;
        const bsuid = bsuidRaw && isBsuid(bsuidRaw) ? bsuidRaw : null;
        if ((!from && !bsuid) || !m.id) {
          console.warn('[webhook] mensagem ignorada: remetente inválido', {
            from: m?.from,
            from_user_id: m?.from_user_id,
            wamid: m?.id,
          });
          continue;
        }
        out.push({
          kind: 'message',
          phoneNumberId: pnid,
          from,
          waId: m.from ? String(m.from) : null,
          bsuid,
          wamid: m.id,
          name: (m.from ? names.get(m.from) : null) ?? (bsuid ? names.get(bsuid) : null) ?? null,
          text: textOf(m),
          type: textOf(m) !== null ? 'text' : (m.type ?? 'unknown'),
          // Sem timestamp, usa agora em vez de Invalid Date — que quebraria
          // o INSERT e faria a Meta reentregar em loop.
          timestamp: Number.isFinite(Number(m.timestamp)) ? new Date(Number(m.timestamp) * 1000) : new Date(),
        });
      }
      for (const s of v.statuses ?? []) {
        if (!s?.id || !STATUSES.has(s.status)) continue;
        const err = s.errors?.[0];
        out.push({
          kind: 'status',
          phoneNumberId: pnid,
          wamid: s.id,
          status: s.status,
          error: err ? `code ${err.code}: ${err.title ?? err.message ?? ''}` : null,
        });
      }
    }
  }
  return out;
}
