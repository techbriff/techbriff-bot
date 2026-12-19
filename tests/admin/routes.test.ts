import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant, tenantInput, KEY } from '../helpers/fixtures.js';
import { getTenant } from '../../src/tenants/repo.js';
import { makeDeps } from '../helpers/app.js';
import { buildServer } from '../../src/server.js';
import { getTemplate } from '../../src/notifier/templates.js';
import { runRetention } from '../../src/admin/retention.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

const auth = { authorization: 'Bearer admin-token' };

describe('admin', () => {
  it('requires the admin token', async () => {
    const app = buildServer(makeDeps(db.pool));
    expect((await app.inject({ method: 'GET', url: '/admin/failures' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/admin/failures', headers: { authorization: 'Bearer x' } })).statusCode,
    ).toBe(401);
  });

  it('creates a tenant without echoing secrets', async () => {
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({
      method: 'POST',
      url: '/admin/tenants',
      headers: auth,
      payload: tenantInput({ waPhoneNumberId: 'pn_admin' }),
    });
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
    const tpl = {
      waTemplateName: 'pedido_saiu',
      language: 'pt_BR',
      variables: ['data.orderNumber'],
      fallbackText: 'Pedido {{data.orderNumber}} saiu!',
    };
    const r = await app.inject({
      method: 'PUT',
      url: `/admin/tenants/${t.id}/templates/order.dispatched`,
      headers: auth,
      payload: tpl,
    });
    expect(r.statusCode).toBe(204);
    expect(await getTemplate(db.pool, t.id, 'order.dispatched')).toEqual({ eventType: 'order.dispatched', ...tpl });
    const bad = await app.inject({
      method: 'PUT',
      url: `/admin/tenants/${t.id}/templates/camera.alert`,
      headers: auth,
      payload: tpl,
    });
    expect(bad.statusCode).toBe(422);
  });

  it('paginates /admin/failures and filters by period', async () => {
    const t = await makeTenant(db.pool);
    const at = (h: number) => new Date(Date.UTC(2026, 10, 9, h));
    for (let i = 0; i < 3; i++) {
      await db.pool.query(
        "INSERT INTO events (tenant_id, event_id, type, payload, status, error, created_at) VALUES ($1,$2,'order.dispatched','{}','failed',$3,$4)",
        [t.id, 'pg' + i, 'e' + i, at(10 + i)],
      );
    }
    const app = buildServer(makeDeps(db.pool));
    const p1 = await app.inject({ url: `/admin/failures?tenantId=${t.id}&limit=2`, headers: auth });
    expect(p1.json().items).toHaveLength(2);
    expect(p1.json().limit).toBe(2);
    const p2 = await app.inject({ url: `/admin/failures?tenantId=${t.id}&limit=2&offset=2`, headers: auth });
    expect(p2.json().items).toHaveLength(1);
    const p3 = await app.inject({ url: `/admin/failures?tenantId=${t.id}&since=2026-11-09T11:00:00Z`, headers: auth });
    expect(p3.json().items.map((x: any) => x.error)).toEqual(['e2', 'e1']);
    const p4 = await app.inject({ url: `/admin/failures?tenantId=${t.id}&until=2026-11-09T10:30:00Z`, headers: auth });
    expect(p4.json().items.map((x: any) => x.error)).toEqual(['e0']);
  });

  it('flags tenants without a handoff phone in the list', async () => {
    await makeTenant(db.pool, { name: 'Com Handoff' });
    await makeTenant(db.pool, { name: 'Sem Handoff', handoffPhone: null });
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({ url: '/admin/tenants', headers: auth });
    const items = r.json().items;
    expect(items.find((x: any) => x.name === 'Com Handoff').handoffMissing).toBe(false);
    expect(items.find((x: any) => x.name === 'Sem Handoff').handoffMissing).toBe(true);
  });

  it('POST /admin/digest/run returns the digest without a webhook configured', async () => {
    const t = await makeTenant(db.pool);
    await db.pool.query(
      "INSERT INTO events (tenant_id, event_id, type, payload, status, error) VALUES ($1,'d1','order.dispatched','{}','failed','x')",
      [t.id],
    );
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({ method: 'POST', url: '/admin/digest/run', headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json().sent).toBe(false);
    expect(r.json().digest.eventsFailed).toBeGreaterThanOrEqual(1);
  });

  it('lists failed events and messages', async () => {
    const t = await makeTenant(db.pool);
    await db.pool.query(
      "INSERT INTO events (tenant_id, event_id, type, payload, status, error) VALUES ($1,'f1','order.dispatched','{}','failed','template_not_configured')",
      [t.id],
    );
    const c = await upsertContact(db.pool, t.id, '+5511933333333');
    await insertMessage(db.pool, {
      tenantId: t.id,
      contactId: c.id,
      direction: 'out',
      kind: 'text',
      body: 'x',
      status: 'failed',
      error: 'meta 500',
    });
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({ url: `/admin/failures?tenantId=${t.id}`, headers: auth });
    expect(r.statusCode).toBe(200);
    const items = r.json().items;
    expect(items.map((i: any) => [i.kind, i.error])).toEqual(
      expect.arrayContaining([
        ['event', 'template_not_configured'],
        ['message', 'meta 500'],
      ]),
    );
  });
});

describe('admin — tenant updates', () => {
  it('PATCH updates FAQ and rotates the token, re-encrypted, without echoing secrets', async () => {
    const t = await makeTenant(db.pool);
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({
      method: 'PATCH',
      url: `/admin/tenants/${t.id}`,
      headers: auth,
      payload: { faq: 'Novo horário: 17h', waAccessToken: 'token-novo' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().faq).toBe('Novo horário: 17h');
    expect(r.json().waAccessToken).toBeUndefined();
    const back = await getTenant(db.pool, KEY, t.id);
    expect(back?.waAccessToken).toBe('token-novo');
    expect(back?.appApiKey).toBe('app-key');
    const raw = await db.pool.query('SELECT wa_access_token FROM tenants WHERE id=$1', [t.id]);
    expect(raw.rows[0].wa_access_token).not.toContain('token-novo');
  });

  it('PATCH leaves fields that were not sent untouched', async () => {
    const t = await makeTenant(db.pool, { active: false, aiDailyLimit: 50, faq: 'antigo', handoffPhone: null });
    const app = buildServer(makeDeps(db.pool));
    await app.inject({ method: 'PATCH', url: `/admin/tenants/${t.id}`, headers: auth, payload: { name: 'Renomeado' } });
    const back = await getTenant(db.pool, KEY, t.id);
    expect(back).toMatchObject({
      name: 'Renomeado',
      active: false,
      aiDailyLimit: 50,
      faq: 'antigo',
      handoffPhone: null,
    });
  });

  it('PATCH rejects bad fields and unknown tenants', async () => {
    const t = await makeTenant(db.pool);
    const app = buildServer(makeDeps(db.pool));
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/admin/tenants/${t.id}`,
          headers: auth,
          payload: { appApiUrl: 'nao-url' },
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/admin/tenants/00000000-0000-0000-0000-000000000000',
          headers: auth,
          payload: { faq: 'x' },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('GET /admin/tenants lists tenants without secrets', async () => {
    await makeTenant(db.pool, { name: 'Listado' });
    const app = buildServer(makeDeps(db.pool));
    const r = await app.inject({ url: '/admin/tenants', headers: auth });
    expect(r.statusCode).toBe(200);
    const item = r.json().items.find((x: any) => x.name === 'Listado');
    expect(item).toBeTruthy();
    expect(item.waAccessToken).toBeUndefined();
  });
});

describe('runRetention', () => {
  it('deletes messages older than 180 days and keeps newer ones', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511944444444');
    const now = new Date('2026-11-09T12:00:00Z');
    const day = 86400_000;
    const old = await insertMessage(db.pool, {
      tenantId: t.id,
      contactId: c.id,
      direction: 'in',
      kind: 'text',
      body: 'old',
      status: 'received',
      createdAt: new Date(now.getTime() - 181 * day),
    });
    const recent = await insertMessage(db.pool, {
      tenantId: t.id,
      contactId: c.id,
      direction: 'in',
      kind: 'text',
      body: 'new',
      status: 'received',
      createdAt: new Date(now.getTime() - 179 * day),
    });
    await runRetention(db.pool, now);
    const ids = (await db.pool.query('SELECT id FROM messages WHERE contact_id=$1', [c.id])).rows.map((r) => r.id);
    expect(ids).toEqual([recent.id]);
    expect(ids).not.toContain(old.id);
  });
});
