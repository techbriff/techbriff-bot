import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant, tenantInput } from '../helpers/fixtures.js';
import { makeDeps } from '../helpers/app.js';
import { buildServer } from '../../src/server.js';
import { getTemplate } from '../../src/notifier/templates.js';
import { runRetention } from '../../src/admin/retention.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => { db = await startTestDb(); });
afterAll(async () => { await db.stop(); });

const auth = { authorization: 'Bearer admin-token' };

describe('admin', () => {
  it('requires the admin token', async () => {
    const app = buildServer(makeDeps(db.pool));
    expect((await app.inject({ method: 'GET', url: '/admin/failures' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/failures', headers: { authorization: 'Bearer x' } })).statusCode).toBe(401);
  });

  it('creates a tenant without echoing secrets', async () => {
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: auth, payload: tenantInput({ waPhoneNumberId: 'pn_admin' }) });
    expect(r.statusCode).toBe(201);
    const body = r.json();
    expect(body.id).toBeTruthy();
    expect(body.waAccessToken).toBeUndefined();
    expect(body.appApiKey).toBeUndefined();
    expect(body.appWebhookSecret).toBeUndefined();
    const bad = await app.inject({ method: 'POST', url: '/admin/tenants', headers: auth, payload: { name: 'x' } });
    expect(bad.statusCode).toBe(422);
  });

  it('upserts a template and rejects unknown event types', async () => {
    const t = await makeTenant(db.pool);
    const app = buildServer(makeDeps(db.pool));
    const tpl = { waTemplateName: 'pedido_saiu', language: 'pt_BR', variables: ['data.orderNumber'], fallbackText: 'Pedido {{data.orderNumber}} saiu!' };
    const r = await app.inject({ method: 'PUT', url: `/admin/tenants/${t.id}/templates/order.dispatched`, headers: auth, payload: tpl });
    expect(r.statusCode).toBe(204);
    expect(await getTemplate(db.pool, t.id, 'order.dispatched')).toEqual({ eventType: 'order.dispatched', ...tpl });
    const bad = await app.inject({ method: 'PUT', url: `/admin/tenants/${t.id}/templates/camera.alert`, headers: auth, payload: tpl });
    expect(bad.statusCode).toBe(422);
  });

  it('lists failed events and messages', async () => {
    const t = await makeTenant(db.pool);
    await db.pool.query("INSERT INTO events (tenant_id, event_id, type, payload, status, error) VALUES ($1,'f1','order.dispatched','{}','failed','template_not_configured')", [t.id]);
    const c = await upsertContact(db.pool, t.id, '+5511933333333');
    await insertMessage(db.pool, { tenantId: t.id, contactId: c.id, direction: 'out', kind: 'text', body: 'x', status: 'failed', error: 'meta 500' });
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({ url: `/admin/failures?tenantId=${t.id}`, headers: auth });
    expect(r.statusCode).toBe(200);
    const items = r.json().items;
    expect(items.map((i: any) => [i.kind, i.error])).toEqual(expect.arrayContaining([['event', 'template_not_configured'], ['message', 'meta 500']]));
  });
});

describe('runRetention', () => {
  it('deletes messages older than 180 days and keeps newer ones', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511944444444');
    const now = new Date('2026-11-09T12:00:00Z');
    const day = 86400_000;
    const old = await insertMessage(db.pool, { tenantId: t.id, contactId: c.id, direction: 'in', kind: 'text', body: 'old', status: 'received', createdAt: new Date(now.getTime() - 181 * day) });
    const recent = await insertMessage(db.pool, { tenantId: t.id, contactId: c.id, direction: 'in', kind: 'text', body: 'new', status: 'received', createdAt: new Date(now.getTime() - 179 * day) });
    await runRetention(db.pool, now);
    const ids = (await db.pool.query('SELECT id FROM messages WHERE contact_id=$1', [c.id])).rows.map((r) => r.id);
    expect(ids).toEqual([recent.id]);
    expect(ids).not.toContain(old.id);
  });
});
