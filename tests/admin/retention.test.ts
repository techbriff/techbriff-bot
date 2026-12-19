import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startTestDb, truncateAll } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { runRetention } from '../../src/admin/retention.js';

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

describe('runRetention', () => {
  it('deletes only terminal event states and never deletes stuck received/sending events', async () => {
    const t = await makeTenant(db.pool);
    const old = new Date('2026-01-01T00:00:00Z');
    const now = new Date('2026-11-09T15:00:00Z');
    for (const status of ['sent', 'skipped', 'failed', 'received', 'sending']) {
      await db.pool.query(
        'INSERT INTO events (tenant_id, event_id, type, payload, status, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [t.id, 'ev-' + status, 'order.dispatched', { phone: '+5511999999999' }, status, old],
      );
    }
    await runRetention(db.pool, now);
    const rows = await db.pool.query('SELECT status FROM events ORDER BY status');
    expect(rows.rows.map((r) => r.status)).toEqual(['received', 'sending']);
  });
});
