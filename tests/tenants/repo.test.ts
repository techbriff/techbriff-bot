import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { KEY, makeTenant } from '../helpers/fixtures.js';
import { getTenant, getTenantByPhoneNumberId } from '../../src/tenants/repo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

describe('tenants repo', () => {
  it('stores secrets encrypted and reads them back in clear', async () => {
    const t = await makeTenant(db.pool);
    const back = await getTenant(db.pool, KEY, t.id);
    expect(back?.waAccessToken).toBe('token-secreto');
    expect(back?.appApiKey).toBe('app-key');
    const raw = await db.pool.query('SELECT wa_access_token FROM tenants WHERE id=$1', [t.id]);
    expect(raw.rows[0].wa_access_token).not.toContain('token-secreto');
  });

  it('finds by phone number id', async () => {
    const t = await makeTenant(db.pool);
    expect((await getTenantByPhoneNumberId(db.pool, KEY, t.waPhoneNumberId))?.id).toBe(t.id);
    expect(await getTenantByPhoneNumberId(db.pool, KEY, 'inexistente')).toBeNull();
  });
});
