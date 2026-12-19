import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startTestDb, truncateAll } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { fakeBoss } from '../helpers/app.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';
import { runSweeper, CLAIM_LEASE_MS } from '../../src/admin/sweeper.js';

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
const OLD = new Date(NOW.getTime() - CLAIM_LEASE_MS - 60_000);
const FRESH = new Date(NOW.getTime() - 60_000);
let seq = 0;

async function setup() {
  const t = await makeTenant(db.pool);
  const phone = '+55119' + String(30000000 + ++seq);
  const c = await upsertContact(db.pool, t.id, phone);
  return { t, c, phone };
}

async function stuckInbound(tenantId: string, contactId: string, at: Date, withReply: boolean) {
  const m = await insertMessage(db.pool, {
    tenantId,
    contactId,
    direction: 'in',
    kind: 'text',
    body: 'oi?',
    wamid: 'wamid.stuck' + seq + Math.random(),
    status: 'received',
    createdAt: at,
  });
  await db.pool.query('UPDATE messages SET handled_at = $2 WHERE id = $1', [m.id, at]);
  if (withReply) {
    await insertMessage(db.pool, {
      tenantId,
      contactId,
      direction: 'out',
      kind: 'text',
      body: 'resposta',
      status: 'sent',
      createdAt: new Date(at.getTime() + 60_000),
    });
  }
  return m;
}

async function eventRow(tenantId: string, phone: string, status: string, createdAt: Date, sendingSince: Date | null) {
  const r = await db.pool.query(
    'INSERT INTO events (tenant_id, event_id, type, payload, status, sending_since, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [tenantId, 'ev' + seq + Math.random(), 'order.dispatched', { phone, data: {} }, status, sendingSince, createdAt],
  );
  return r.rows[0].id as string;
}

describe('runSweeper', () => {
  it('releases a stuck inbound claim and re-enqueues the job', async () => {
    const s = await setup();
    const m = await stuckInbound(s.t.id, s.c.id, OLD, false);
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, NOW);
    expect(r.inboundReleased).toBe(1);
    expect(r.inboundRequeued).toBe(1);
    expect(boss.sent).toHaveLength(1);
    expect(boss.sent[0]).toMatchObject({
      name: 'inbound',
      data: { tenantId: s.t.id, contactId: s.c.id, messageId: m.id },
    });
    const row = await db.pool.query('SELECT handled_at FROM messages WHERE id=$1', [m.id]);
    expect(row.rows[0].handled_at).toBeNull();
  });

  it('does not release a claim when the client already got a reply', async () => {
    const s = await setup();
    const m = await stuckInbound(s.t.id, s.c.id, OLD, true);
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, NOW);
    expect(r.inboundReleased).toBe(0);
    expect(boss.sent).toHaveLength(0);
    const row = await db.pool.query('SELECT handled_at FROM messages WHERE id=$1', [m.id]);
    expect(row.rows[0].handled_at).not.toBeNull();
  });

  it('ignores fresh claims', async () => {
    const s = await setup();
    await stuckInbound(s.t.id, s.c.id, FRESH, false);
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, NOW);
    expect(r.inboundReleased).toBe(0);
    expect(boss.sent).toHaveLength(0);
  });

  it('recovers a stuck sending event and re-enqueues it grouped by phone', async () => {
    const s = await setup();
    const id = await eventRow(s.t.id, s.phone, 'sending', OLD, OLD);
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, NOW);
    expect(r.eventsRecovered).toBe(1);
    expect(r.eventsRequeued).toBe(1);
    expect(r.orphanEventsRequeued).toBe(0);
    expect(boss.sent).toHaveLength(1);
    expect(boss.sent[0]).toMatchObject({
      name: 'notify',
      data: { eventRowId: id },
      options: { group: { id: `${s.t.id}:${s.phone}` } },
    });
    const row = await db.pool.query('SELECT status, sending_since FROM events WHERE id=$1', [id]);
    expect(row.rows[0]).toEqual({ status: 'received', sending_since: null });
  });

  it('re-enqueues orphan received events and orphan inbound messages', async () => {
    const s = await setup();
    const evId = await eventRow(s.t.id, s.phone, 'received', OLD, null);
    const m = await insertMessage(db.pool, {
      tenantId: s.t.id,
      contactId: s.c.id,
      direction: 'in',
      kind: 'text',
      body: 'órfã',
      status: 'received',
      createdAt: OLD,
    });
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, NOW);
    expect(r.orphanEventsRequeued).toBe(1);
    expect(r.orphanInboundRequeued).toBe(1);
    expect(boss.sent).toHaveLength(2);
    expect(boss.sent.map((j: any) => j.name).sort()).toEqual(['inbound', 'notify']);
    expect(boss.sent.find((j: any) => j.name === 'notify')!.data).toEqual({ eventRowId: evId });
    expect(boss.sent.find((j: any) => j.name === 'inbound')!.data).toEqual({
      tenantId: s.t.id,
      contactId: s.c.id,
      messageId: m.id,
    });
  });

  it('ignores fresh orphans', async () => {
    const s = await setup();
    await eventRow(s.t.id, s.phone, 'received', FRESH, null);
    await insertMessage(db.pool, {
      tenantId: s.t.id,
      contactId: s.c.id,
      direction: 'in',
      kind: 'text',
      body: 'nova',
      status: 'received',
      createdAt: FRESH,
    });
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, NOW);
    expect(r).toEqual({
      inboundReleased: 0,
      inboundRequeued: 0,
      eventsRecovered: 0,
      eventsRequeued: 0,
      orphanEventsRequeued: 0,
      orphanInboundRequeued: 0,
    });
    expect(boss.sent).toHaveLength(0);
  });
});
