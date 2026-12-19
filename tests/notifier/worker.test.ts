import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { makeDeps, fakeChannel } from '../helpers/app.js';
import { upsertContact, markInbound } from '../../src/contacts/repo.js';
import { upsertTemplate } from '../../src/notifier/templates.js';
import { handleNotify, TemporaryError } from '../../src/notifier/worker.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

const NOW = new Date('2026-11-09T15:00:00Z');
let seq = 0;

async function setup(
  opts: { optIn?: boolean; inboundAgoH?: number; template?: boolean; data?: object; payloadOptIn?: boolean } = {},
) {
  const t = await makeTenant(db.pool);
  const phone = '+55119' + String(10000000 + ++seq);
  const c = await upsertContact(db.pool, t.id, phone);
  if (opts.optIn) await db.pool.query('UPDATE contacts SET opted_in_at=$2 WHERE id=$1', [c.id, new Date('2026-01-01')]);
  if (opts.inboundAgoH !== undefined)
    await markInbound(db.pool, c.id, new Date(NOW.getTime() - opts.inboundAgoH * 3600_000));
  if (opts.template !== false) {
    await upsertTemplate(db.pool, t.id, {
      eventType: 'order.dispatched',
      waTemplateName: 'pedido_saiu',
      language: 'pt_BR',
      variables: ['data.orderNumber'],
      fallbackText: 'Pedido {{data.orderNumber}} saiu!',
    });
  }
  const payload: any = {
    eventId: 'e' + seq,
    type: 'order.dispatched',
    phone,
    data: opts.data ?? { orderNumber: '42' },
  };
  if (opts.payloadOptIn) payload.optIn = true;
  const ev = await db.pool.query(
    'INSERT INTO events (tenant_id, event_id, type, payload) VALUES ($1,$2,$3,$4) RETURNING id',
    [t.id, payload.eventId, payload.type, payload],
  );
  return { t, c, phone, eventRowId: ev.rows[0].id as string };
}

const status = async (id: string) =>
  (await db.pool.query('SELECT status, error FROM events WHERE id=$1', [id])).rows[0];

describe('handleNotify', () => {
  it('skips contacts without opt-in', async () => {
    const s = await setup();
    const ch = fakeChannel();
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    expect((await status(s.eventRowId)).status).toBe('skipped');
    expect(ch.calls).toHaveLength(0);
  });

  it('accepts opt-in carried by the event', async () => {
    const s = await setup({ payloadOptIn: true });
    const ch = fakeChannel();
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    expect(ch.calls[0].kind).toBe('template');
    expect((await status(s.eventRowId)).status).toBe('sent');
  });

  it('sends free text when the 24h window is open', async () => {
    const s = await setup({ inboundAgoH: 2 });
    const ch = fakeChannel();
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    expect(ch.calls).toEqual([{ kind: 'text', to: s.phone, body: 'Pedido 42 saiu!' }]);
    expect((await status(s.eventRowId)).status).toBe('sent');
    const m = await db.pool.query('SELECT direction, kind, wamid, event_id FROM messages WHERE contact_id=$1', [
      s.c.id,
    ]);
    expect(m.rows[0]).toMatchObject({ direction: 'out', kind: 'text', event_id: s.eventRowId });
    expect(m.rows[0].wamid).toMatch(/^wamid/);
  });

  it('sends the template when the window is closed', async () => {
    const s = await setup({ optIn: true, inboundAgoH: 30 });
    const ch = fakeChannel();
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    expect(ch.calls).toEqual([
      { kind: 'template', to: s.phone, name: 'pedido_saiu', language: 'pt_BR', params: ['42'] },
    ]);
    const m = await db.pool.query('SELECT kind, template_name FROM messages WHERE contact_id=$1', [s.c.id]);
    expect(m.rows[0]).toEqual({ kind: 'template', template_name: 'pedido_saiu' });
  });

  it('fails without a configured template', async () => {
    const s = await setup({ optIn: true, template: false });
    await handleNotify(makeDeps(db.pool, { now: () => NOW }), { eventRowId: s.eventRowId });
    expect(await status(s.eventRowId)).toEqual({ status: 'failed', error: 'template_not_configured' });
  });

  it('fails on a missing variable without calling the channel', async () => {
    const s = await setup({ optIn: true, data: {} });
    const ch = fakeChannel();
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    const st = await status(s.eventRowId);
    expect(st.status).toBe('failed');
    expect(st.error).toContain('data.orderNumber');
    expect(ch.calls).toHaveLength(0);
  });

  it('fails permanently on permanent channel errors', async () => {
    const s = await setup({ optIn: true });
    const ch = fakeChannel({ ok: false, permanent: true, error: 'meta 401 code 190: token expirado' });
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    expect(await status(s.eventRowId)).toEqual({ status: 'failed', error: 'meta 401 code 190: token expirado' });
  });

  it('throws TemporaryError on temporary channel errors', async () => {
    const s = await setup({ optIn: true });
    const ch = fakeChannel({ ok: false, permanent: false, error: 'meta 500' });
    await expect(
      handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId }),
    ).rejects.toBeInstanceOf(TemporaryError);
    expect((await status(s.eventRowId)).status).toBe('received');
  });

  it('does nothing for an already processed event', async () => {
    const s = await setup({ optIn: true });
    const ch = fakeChannel();
    const deps = makeDeps(db.pool, { channel: ch, now: () => NOW });
    await handleNotify(deps, { eventRowId: s.eventRowId });
    await handleNotify(deps, { eventRowId: s.eventRowId });
    expect(ch.calls).toHaveLength(1);
  });

  it('marks the event failed on the last attempt instead of leaving it stuck', async () => {
    const s = await setup({ optIn: true });
    const ch = fakeChannel({ ok: false, permanent: false, error: 'meta 503' });
    await expect(
      handleNotify(
        makeDeps(db.pool, { channel: ch, now: () => NOW }),
        { eventRowId: s.eventRowId },
        { lastAttempt: true },
      ),
    ).resolves.toBeUndefined();
    expect(await status(s.eventRowId)).toEqual({ status: 'failed', error: 'meta 503' });
  });

  it('sends once even if two workers pick the same event at the same time', async () => {
    const s = await setup({ optIn: true });
    const ch = fakeChannel();
    const deps = makeDeps(db.pool, { channel: ch, now: () => NOW });
    await Promise.all([
      handleNotify(deps, { eventRowId: s.eventRowId }),
      handleNotify(deps, { eventRowId: s.eventRowId }),
    ]);
    expect(ch.calls).toHaveLength(1);
  });

  it('does not resend when saving fails after Meta accepted the message', async () => {
    const s = await setup({ optIn: true });
    const ch = fakeChannel();
    let broken = true;
    const pool = new Proxy(db.pool, {
      get(target, prop) {
        if (prop === 'query') {
          return (sql: string, params?: unknown[]) => {
            if (broken && sql.startsWith('INSERT INTO messages')) {
              broken = false;
              return Promise.reject(new Error('db blip'));
            }
            return target.query(sql, params as any);
          };
        }
        return (target as any)[prop];
      },
    });
    const deps = makeDeps(pool as any, { channel: ch, now: () => NOW });
    await handleNotify(deps, { eventRowId: s.eventRowId }).catch(() => {});
    await handleNotify(deps, { eventRowId: s.eventRowId }).catch(() => {});
    expect(ch.calls).toHaveLength(1);
    expect((await status(s.eventRowId)).status).toBe('sent');
  });

  it('não envia avisos para quem pediu para parar, nem com optIn no evento', async () => {
    const s = await setup({ optIn: true, inboundAgoH: 1, payloadOptIn: true });
    await db.pool.query('UPDATE contacts SET opted_out_at=$2 WHERE id=$1', [s.c.id, NOW]);
    const ch = fakeChannel();
    await handleNotify(makeDeps(db.pool, { channel: ch, now: () => NOW }), { eventRowId: s.eventRowId });
    expect(ch.calls).toHaveLength(0);
    expect(await status(s.eventRowId)).toEqual({ status: 'skipped', error: 'opt_out' });
  });
});
