import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';
import { isPhoneLimited, consumeAiQuota } from '../../src/conversation/limits.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

const NOW = new Date('2026-11-09T15:00:00Z');

describe('consumeAiQuota', () => {
  it('allows up to aiDailyLimit calls per day', async () => {
    const t = await makeTenant(db.pool, { aiDailyLimit: 500 });
    await db.pool.query("INSERT INTO ai_usage (tenant_id, day, calls) VALUES ($1, '2026-11-09', 499)", [t.id]);
    expect(await consumeAiQuota(db.pool, t, NOW)).toBe(true);
    expect(await consumeAiQuota(db.pool, t, NOW)).toBe(false);
    const u = await db.pool.query('SELECT calls FROM ai_usage WHERE tenant_id=$1', [t.id]);
    expect(u.rows[0].calls).toBe(500);
  });
});

describe('isPhoneLimited', () => {
  it('blocks the 21st inbound message from one phone within an hour', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511922222222');
    const add = (minAgo: number) =>
      insertMessage(db.pool, {
        tenantId: t.id,
        contactId: c.id,
        direction: 'in',
        kind: 'text',
        body: 'x',
        status: 'received',
        createdAt: new Date(NOW.getTime() - minAgo * 60_000),
      });
    await add(90);
    for (let i = 0; i < 20; i++) await add(i);
    expect(await isPhoneLimited(db.pool, c, NOW)).toBe(false);
    await add(0);
    expect(await isPhoneLimited(db.pool, c, NOW)).toBe(true);
  });
});
