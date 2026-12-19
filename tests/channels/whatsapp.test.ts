import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createWhatsAppChannel, isBsuid, parseWebhook, verifyMetaSignature } from '../../src/channels/whatsapp.js';
import { signSha256 } from '../../src/lib/hmac.js';

const creds = { phoneNumberId: 'PNID', accessToken: 'TOK' };
const batch = JSON.parse(readFileSync(new URL('../fixtures/meta/batch.json', import.meta.url), 'utf8'));

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('whatsapp channel', () => {
  it('sendText posts the right request and returns wamid', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'wamid.X' }] });
    const ch = createWhatsAppChannel({ graphVersion: 'v23.0', fetch: f.fn });
    const r = await ch.sendText(creds, '+5511999999999', 'olá');
    expect(r).toEqual({ ok: true, wamid: 'wamid.X' });
    expect(f.calls[0].url).toBe('https://graph.facebook.com/v23.0/PNID/messages');
    expect((f.calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer TOK');
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      to: '5511999999999',
      type: 'text',
      text: { body: 'olá' },
    });
  });

  it('sendTemplate sends body parameters', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'wamid.T' }] });
    const ch = createWhatsAppChannel({ graphVersion: 'v23.0', fetch: f.fn });
    await ch.sendTemplate(creds, '+5511999999999', 'pedido_saiu', 'pt_BR', ['123', '20 min']);
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.type).toBe('template');
    expect(body.template).toEqual({
      name: 'pedido_saiu',
      language: { code: 'pt_BR' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: '123' },
            { type: 'text', text: '20 min' },
          ],
        },
      ],
    });
  });

  it('classifies temporary errors', async () => {
    const ch = createWhatsAppChannel({
      graphVersion: 'v23.0',
      fetch: fakeFetch(500, { error: { code: 1, message: 'x' } }).fn,
    });
    const r = await ch.sendText(creds, '+5511999999999', 'a');
    expect(r).toMatchObject({ ok: false, permanent: false });
    const net = createWhatsAppChannel({
      graphVersion: 'v23.0',
      fetch: (async () => {
        throw new Error('ECONNRESET');
      }) as any,
    });
    expect(await net.sendText(creds, '+5511999999999', 'a')).toMatchObject({ ok: false, permanent: false });
  });

  it.each([190, 131026, 132001])('classifies code %i as permanent', async (code) => {
    const ch = createWhatsAppChannel({
      graphVersion: 'v23.0',
      fetch: fakeFetch(400, { error: { code, message: 'boom' } }).fn,
    });
    const r = await ch.sendText(creds, '+5511999999999', 'a');
    expect(r).toMatchObject({ ok: false, permanent: true });
    if (!r.ok) expect(r.error).toContain(String(code));
  });

  it.each([132000, 132005, 132012, 131008, 131047])('treats 4xx code %i as permanent', async (code) => {
    const ch = createWhatsAppChannel({
      graphVersion: 'v23.0',
      fetch: fakeFetch(400, { error: { code, message: 'x' } }).fn,
    });
    expect(await ch.sendText(creds, '+5511999999999', 'a')).toMatchObject({ ok: false, permanent: true });
  });

  it.each([4, 80007, 130429, 131056])('treats throttling code %i as temporary', async (code) => {
    const ch = createWhatsAppChannel({
      graphVersion: 'v23.0',
      fetch: fakeFetch(400, { error: { code, message: 'x' } }).fn,
    });
    expect(await ch.sendText(creds, '+5511999999999', 'a')).toMatchObject({ ok: false, permanent: false });
  });

  it('parseWebhook returns every message and status', () => {
    const items = parseWebhook(batch);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      kind: 'message',
      phoneNumberId: 'PNID',
      from: '+5511999999999',
      wamid: 'wamid.IN1',
      name: 'Ana',
      text: 'cadê meu pedido?',
      type: 'text',
    });
    expect(items[1]).toMatchObject({ kind: 'message', text: null, type: 'audio' });
    expect(items[2]).toMatchObject({ kind: 'status', wamid: 'wamid.OUT1', status: 'delivered', error: null });
    expect(parseWebhook({})).toEqual([]);
    expect(parseWebhook(null)).toEqual([]);
  });

  it('falls back to now when the message has no timestamp', () => {
    const body = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'P' },
                messages: [{ from: '5511999999999', id: 'no-ts', type: 'text', text: { body: 'oi' } }],
              },
            },
          ],
        },
      ],
    };
    const items = parseWebhook(body);
    expect(items).toHaveLength(1);
    const ts = (items[0] as any).timestamp;
    expect(ts instanceof Date).toBe(true);
    expect(Number.isNaN(ts.getTime())).toBe(false);
  });

  it('parseWebhook aceita mensagem só com BSUID, sem from', () => {
    const body = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'P' },
                contacts: [{ user_id: 'BR.13491208655302741918', profile: { name: 'Ana', username: 'ana' } }],
                messages: [
                  {
                    from_user_id: 'BR.13491208655302741918',
                    id: 'w1',
                    timestamp: '1',
                    type: 'text',
                    text: { body: 'oi' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const items = parseWebhook(body);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'message',
      from: null,
      waId: null,
      bsuid: 'BR.13491208655302741918',
      name: 'Ana',
      text: 'oi',
    });
  });

  it('parseWebhook mantém telefone e captura BSUID quando vêm os dois', () => {
    const body = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'P' },
                messages: [
                  {
                    from: '5511999999999',
                    from_user_id: 'BR.123abc',
                    id: 'w2',
                    timestamp: '1',
                    type: 'text',
                    text: { body: 'oi' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    expect(parseWebhook(body)[0]).toMatchObject({ from: '+5511999999999', bsuid: 'BR.123abc' });
  });

  it('parseWebhook descarta remetente sem telefone e sem BSUID válido', () => {
    const body = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'P' },
                messages: [
                  { from_user_id: 'não-é-bsuid', id: 'w3', timestamp: '1', type: 'text', text: { body: 'oi' } },
                ],
              },
            },
          ],
        },
      ],
    };
    expect(parseWebhook(body)).toEqual([]);
    expect(isBsuid('BR.123abc')).toBe(true);
    expect(isBsuid('+5511999999999')).toBe(false);
  });

  it('sendText para BSUID usa recipient, não to', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'wamid.B' }] });
    const ch = createWhatsAppChannel({ graphVersion: 'v23.0', fetch: f.fn });
    await ch.sendText(creds, 'BR.13491208655302741918', 'olá');
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      recipient: 'BR.13491208655302741918',
      type: 'text',
      text: { body: 'olá' },
    });
  });

  it('verifyMetaSignature checks the raw body', () => {
    const raw = Buffer.from(JSON.stringify(batch));
    expect(verifyMetaSignature(raw, 'sec', signSha256(raw, 'sec'))).toBe(true);
    expect(verifyMetaSignature(Buffer.from('x'), 'sec', signSha256(raw, 'sec'))).toBe(false);
  });

  it('maps button and interactive replies to text and drops reactions and system messages', () => {
    const body = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'P' },
                messages: [
                  {
                    from: '5511999999999',
                    id: 'b1',
                    timestamp: '1',
                    type: 'button',
                    button: { text: 'Confirmar', payload: 'x' },
                  },
                  {
                    from: '5511999999999',
                    id: 'i1',
                    timestamp: '1',
                    type: 'interactive',
                    interactive: { type: 'button_reply', button_reply: { id: 'y', title: 'Sim' } },
                  },
                  {
                    from: '5511999999999',
                    id: 'i2',
                    timestamp: '1',
                    type: 'interactive',
                    interactive: { type: 'list_reply', list_reply: { id: 'z', title: 'Pedido 7' } },
                  },
                  { from: '5511999999999', id: 'r1', timestamp: '1', type: 'reaction', reaction: { emoji: '👍' } },
                  { from: '5511999999999', id: 's1', timestamp: '1', type: 'system', system: {} },
                  { from: '5511999999999', id: 'u1', timestamp: '1', type: 'unsupported' },
                ],
              },
            },
          ],
        },
      ],
    };
    expect(parseWebhook(body).map((m: any) => [m.wamid, m.type, m.text])).toEqual([
      ['b1', 'text', 'Confirmar'],
      ['i1', 'text', 'Sim'],
      ['i2', 'text', 'Pedido 7'],
    ]);
  });
});
