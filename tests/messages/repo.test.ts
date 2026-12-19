import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage, updateStatusByWamid, recentMessages } from '../../src/messages/repo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

describe('messages repo', () => {
  it('dedupes by wamid and updates status', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511999999999');
    const base = {
      tenantId: t.id,
      contactId: c.id,
      direction: 'in' as const,
      kind: 'text' as const,
      body: 'oi',
      wamid: 'wamid.1',
      status: 'received' as const,
    };
    expect((await insertMessage(db.pool, base)).inserted).toBe(true);
    expect((await insertMessage(db.pool, base)).inserted).toBe(false);
    expect(await updateStatusByWamid(db.pool, 'wamid.1', 'read')).toBe(true);
    expect(await updateStatusByWamid(db.pool, 'desconhecido', 'read')).toBe(false);
  });

  it('does not let a stale status overwrite a newer one', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511999999998');
    await insertMessage(db.pool, {
      tenantId: t.id,
      contactId: c.id,
      direction: 'out',
      kind: 'text',
      body: 'x',
      wamid: 'wamid.2',
      status: 'sent',
    });
    expect(await updateStatusByWamid(db.pool, 'wamid.2', 'read')).toBe(true);
    expect(await updateStatusByWamid(db.pool, 'wamid.2', 'sent')).toBe(false);
    const row = await db.pool.query("SELECT status FROM messages WHERE wamid='wamid.2'");
    expect(row.rows[0].status).toBe('read');
  });

  it('recentMessages returns the last N in chronological order', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511999999990');
    for (let i = 0; i < 12; i++) {
      await insertMessage(db.pool, {
        tenantId: t.id,
        contactId: c.id,
        direction: 'in',
        kind: 'text',
        body: 'm' + i,
        status: 'received',
        createdAt: new Date(Date.UTC(2026, 10, 9, 12, i)),
      });
    }
    const r = await recentMessages(db.pool, c.id, 10);
    expect(r.map((m) => m.body)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11']);
  });
});
