import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startTestDb, truncateAll } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';
import { buildFailuresDigest, formatDigest, sendFailuresDigest } from '../../src/admin/digest.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});
beforeEach(async () => {
  await truncateAll(db.pool);
});

const NOW = new Date('2026-11-09T15:00:00Z');
const HOUR_AGO = new Date(NOW.getTime() - 3600_000);

async function failedEvent(tenantId: string, type: string, error: string, at: Date) {
  await db.pool.query(
    "INSERT INTO events (tenant_id, event_id, type, payload, status, error, created_at) VALUES ($1,$2,$3,'{}','failed',$4,$5)",
    [tenantId, 'ev-' + type + '-' + Math.random(), type, error, at],
  );
}

describe('buildFailuresDigest', () => {
  it('counts failures in the last 24h and flags tenants without handoff', async () => {
    const withHandoff = await makeTenant(db.pool);
    const withoutHandoff = await makeTenant(db.pool, { handoffPhone: null, name: 'Sem Handoff' });
    const c1 = await upsertContact(db.pool, withHandoff.id, '+5511911111111');
    const c2 = await upsertContact(db.pool, withoutHandoff.id, '+5511922222222');
    await failedEvent(withHandoff.id, 'order.dispatched', 'template_not_configured', HOUR_AGO);
    await failedEvent(withHandoff.id, 'handoff.alert', 'meta 400', HOUR_AGO);
    // Fora da janela de 24h: não conta.
    await failedEvent(withHandoff.id, 'order.dispatched', 'antigo', new Date(NOW.getTime() - 25 * 3600_000));
    await insertMessage(db.pool, {
      tenantId: withHandoff.id,
      contactId: c1.id,
      direction: 'out',
      kind: 'text',
      body: 'x',
      status: 'failed',
      error: 'meta 500',
      createdAt: HOUR_AGO,
    });
    const m2 = await insertMessage(db.pool, {
      tenantId: withoutHandoff.id,
      contactId: c2.id,
      direction: 'in',
      kind: 'text',
      body: 'oi',
      status: 'received',
      createdAt: NOW,
    });
    await db.pool.query(
      "INSERT INTO ai_logs (message_id, model, tool_calls, error) VALUES ($1,'m','[]','gemini: 429')",
      [m2.id],
    );
    const d = await buildFailuresDigest(db.pool, NOW);
    expect(d.eventsFailed).toBe(2);
    expect(d.messagesFailed).toBe(1);
    expect(d.handoffAlertsFailed).toBe(1);
    expect(d.aiErrors).toBe(1);
    expect(d.tenantsWithoutHandoff).toEqual([{ id: withoutHandoff.id, name: 'Sem Handoff', aiErrors24h: 1 }]);
    expect(d.topErrors).toHaveLength(3);
    expect(d.topErrors).toEqual(expect.arrayContaining([{ error: 'meta 500', count: 1 }]));
    expect(formatDigest(d)).toContain('eventos com falha: 2');
    expect(formatDigest(d)).toContain('Sem Handoff');
  });
});

describe('sendFailuresDigest', () => {
  it('does not send without a webhook configured', async () => {
    const t = await makeTenant(db.pool);
    await failedEvent(t.id, 'order.dispatched', 'x', NOW);
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const r = await sendFailuresDigest(db.pool, {}, NOW, fetchFn);
    expect(r.sent).toBe(false);
    expect(r.reason).toContain('não configurado');
    expect(calls).toBe(0);
  });

  it('sends the digest when there are failures', async () => {
    const t = await makeTenant(db.pool);
    await failedEvent(t.id, 'order.dispatched', 'x', NOW);
    const bodies: string[] = [];
    const fetchFn = (async (_url: string, init: any) => {
      bodies.push(init.body);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const r = await sendFailuresDigest(db.pool, { alertWebhookUrl: 'https://hook.test/x' }, NOW, fetchFn);
    expect(r.sent).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('Resumo de falhas');
    expect(JSON.parse(bodies[0]).eventsFailed).toBe(1);
  });

  it('does not send when there is nothing to report', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const r = await sendFailuresDigest(db.pool, { alertWebhookUrl: 'https://hook.test/x' }, NOW, fetchFn);
    expect(r.sent).toBe(false);
    expect(r.reason).toContain('sem falhas');
    expect(calls).toBe(0);
  });

  it('reports a webhook that answers with an error', async () => {
    const t = await makeTenant(db.pool);
    await failedEvent(t.id, 'order.dispatched', 'x', NOW);
    const fetchFn = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    const r = await sendFailuresDigest(db.pool, { alertWebhookUrl: 'https://hook.test/x' }, NOW, fetchFn);
    expect(r.sent).toBe(false);
    expect(r.reason).toContain('500');
  });
});
