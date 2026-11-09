import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { migrate } from '../../src/db/migrate.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => { db = await startTestDb(); });
afterAll(async () => { await db.stop(); });

describe('migrate', () => {
  it('creates all tables', async () => {
    const r = await db.pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
    );
    const names = r.rows.map((x) => x.table_name);
    for (const t of ['tenants', 'contacts', 'events', 'messages', 'templates', 'ai_logs', 'ai_usage']) {
      expect(names).toContain(t);
    }
  });

  it('is idempotent', async () => {
    await expect(migrate(db.pool)).resolves.toBeUndefined();
  });
});
