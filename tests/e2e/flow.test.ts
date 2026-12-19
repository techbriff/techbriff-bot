import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { tenantInput } from '../helpers/fixtures.js';
import { makeDeps, fakeBoss, fakeChannel } from '../helpers/app.js';
import { buildServer } from '../../src/server.js';
import { signSha256 } from '../../src/lib/hmac.js';
import { handleNotify } from '../../src/notifier/worker.js';
import { handleInbound } from '../../src/conversation/worker.js';
import { drainWebhookProcessing } from '../../src/webhooks/routes.js';
import type { AiClient, ToolDef } from '../../src/ai/types.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

describe('end to end', () => {
  it('aviso por template, pergunta respondida pela IA, novo aviso como texto livre', async () => {
    const boss = fakeBoss();
    const channel = fakeChannel();
    const seenTools: string[][] = [];
    const ai: AiClient = {
      model: 'fake',
      async chat({ tools }: { tools: ToolDef[] }) {
        seenTools.push(tools.map((t) => t.name));
        return { ok: true, text: 'Seu pedido 7 saiu para entrega!', toolCalls: [], tokensIn: 1, tokensOut: 1 };
      },
    };
    const deps = makeDeps(db.pool, { boss: boss as any, channel, ai, now: () => new Date('2026-11-09T15:00:00Z') });
    const app = buildServer(deps);
    const auth = { authorization: 'Bearer admin-token' };

    const t = (
      await app.inject({
        method: 'POST',
        url: '/admin/tenants',
        headers: auth,
        payload: tenantInput({ waPhoneNumberId: 'PN_E2E' }),
      })
    ).json();
    await app.inject({
      method: 'PUT',
      url: `/admin/tenants/${t.id}/templates/order.dispatched`,
      headers: auth,
      payload: {
        waTemplateName: 'pedido_saiu',
        language: 'pt_BR',
        variables: ['data.orderNumber'],
        fallbackText: 'Pedido {{data.orderNumber}} saiu!',
      },
    });

    const sendEvent = async (eventId: string) => {
      const payload = JSON.stringify({
        eventId,
        type: 'order.dispatched',
        phone: '11 99999-9999',
        optIn: true,
        data: { orderNumber: '7' },
      });
      const r = await app.inject({
        method: 'POST',
        url: '/events',
        payload,
        headers: {
          'content-type': 'application/json',
          'x-techbriff-tenant': t.id,
          'x-techbriff-signature': signSha256(payload, 'hook-secret-0123456'),
        },
      });
      expect(r.statusCode).toBe(202);
    };
    const drain = async () => {
      while (boss.sent.length) {
        const job = boss.sent.shift()!;
        if (job.name === 'notify') await handleNotify(deps, job.data);
        if (job.name === 'inbound') await handleInbound(deps, job.data);
      }
    };

    await sendEvent('e1');
    await drain();
    expect(channel.calls.at(-1)).toMatchObject({
      kind: 'template',
      to: '+5511999999999',
      name: 'pedido_saiu',
      params: ['7'],
    });

    const meta = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'PN_E2E' },
                contacts: [{ wa_id: '5511999999999', profile: { name: 'Ana' } }],
                messages: [
                  {
                    from: '5511999999999',
                    id: 'wamid.E2E',
                    timestamp: String(Date.parse('2026-11-09T14:59:00Z') / 1000),
                    type: 'text',
                    text: { body: 'cadê meu pedido?' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const w = await app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      payload: meta,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signSha256(meta, 'meta-secret') },
    });
    expect(w.statusCode).toBe(200);
    // R3: o webhook responde 200 antes de persistir/enfileirar o lote.
    await drainWebhookProcessing();
    await drain();
    expect(seenTools[0]).toContain('consultarPedidos');
    expect(channel.calls.at(-1)).toEqual({
      kind: 'text',
      to: '+5511999999999',
      body: 'Seu pedido 7 saiu para entrega!',
    });

    await sendEvent('e2');
    await drain();
    expect(channel.calls.at(-1)).toEqual({ kind: 'text', to: '+5511999999999', body: 'Pedido 7 saiu!' });
  });
});
