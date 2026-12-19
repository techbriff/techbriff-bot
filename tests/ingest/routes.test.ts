import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { makeDeps, fakeBoss } from '../helpers/app.js';
import { buildServer } from '../../src/server.js';
import { signSha256 } from '../../src/lib/hmac.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

function post(app: any, tenantId: string, body: object, secret = 'hook-secret-0123456') {
  const payload = JSON.stringify(body);
  return app.inject({
    method: 'POST',
    url: '/events',
    payload,
    headers: {
      'content-type': 'application/json',
      'x-techbriff-tenant': tenantId,
      'x-techbriff-signature': signSha256(payload, secret),
    },
  });
}

const ev = (o: object = {}) => ({
  eventId: 'ord_1_dispatched',
  type: 'order.dispatched',
  phone: '(11) 99999-9999',
  occurredAt: '2026-11-09T15:00:00Z',
  data: { orderNumber: '1' },
  ...o,
});

describe('POST /events', () => {
  it('rejects unknown tenant, inactive tenant and bad signature with 401', async () => {
    const t = await makeTenant(db.pool);
    const off = await makeTenant(db.pool, { active: false });
    const app = buildServer(makeDeps(db.pool));
    expect((await post(app, '00000000-0000-0000-0000-000000000000', ev())).statusCode).toBe(401);
    expect((await post(app, 'nao-uuid', ev())).statusCode).toBe(401);
    expect((await post(app, off.id, ev())).statusCode).toBe(401);
    expect((await post(app, t.id, ev(), 'errado')).statusCode).toBe(401);
  });

  it('rejects invalid payloads with 422', async () => {
    const t = await makeTenant(db.pool);
    const app = buildServer(makeDeps(db.pool));
    expect((await post(app, t.id, ev({ eventId: undefined }))).statusCode).toBe(422);
    expect((await post(app, t.id, ev({ phone: 'abc' }))).statusCode).toBe(422);
    expect((await post(app, t.id, ev({ type: 'camera.alert' }))).statusCode).toBe(422);
  });

  it('stores, normalizes the phone and enqueues once per eventId', async () => {
    const t = await makeTenant(db.pool);
    const boss = fakeBoss();
    const app = buildServer(makeDeps(db.pool, { boss: boss as any }));
    expect((await post(app, t.id, ev())).statusCode).toBe(202);
    expect((await post(app, t.id, ev())).statusCode).toBe(202);
    const rows = await db.pool.query('SELECT id, payload, status FROM events WHERE tenant_id=$1', [t.id]);
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0].payload.phone).toBe('+5511999999999');
    expect(boss.sent).toEqual([
      { name: 'notify', data: { eventRowId: rows.rows[0].id }, options: { group: { id: `${t.id}:+5511999999999` } } },
    ]);
  });

  it('groups notify jobs by tenant and phone, so one customer’s notices stay in order', async () => {
    const t = await makeTenant(db.pool);
    const boss = fakeBoss();
    const app = buildServer(makeDeps(db.pool, { boss: boss as any }));
    expect((await post(app, t.id, ev({ eventId: 'e1' }))).statusCode).toBe(202);
    expect((await post(app, t.id, ev({ eventId: 'e2', phone: '(11) 98888-7777' }))).statusCode).toBe(202);
    expect((await post(app, t.id, ev({ eventId: 'e3' }))).statusCode).toBe(202);
    expect(boss.sent.map((j: any) => j.options)).toEqual([
      { group: { id: `${t.id}:+5511999999999` } },
      { group: { id: `${t.id}:+5511988887777` } },
      { group: { id: `${t.id}:+5511999999999` } },
    ]);
  });

  it('answers 503 and forgets the event when the queue is down, so the app can retry', async () => {
    const t = await makeTenant(db.pool);
    const boss = {
      send: async () => {
        throw new Error('db down');
      },
    };
    const app = buildServer(makeDeps(db.pool, { boss: boss as any }));
    expect((await post(app, t.id, ev({ eventId: 'retry_me' }))).statusCode).toBe(503);
    const rows = await db.pool.query("SELECT 1 FROM events WHERE tenant_id=$1 AND event_id='retry_me'", [t.id]);
    expect(rows.rowCount).toBe(0);
  });
});
