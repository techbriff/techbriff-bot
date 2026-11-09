import type pg from 'pg';
import type { Tenant } from '../tenants/repo.js';
import type { Contact } from '../contacts/repo.js';

export const PHONE_LIMIT_PER_HOUR = 20;

function localDay(now: Date): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

export async function isPhoneLimited(pool: pg.Pool, contact: Contact, now: Date): Promise<boolean> {
  const r = await pool.query(
    "SELECT count(*)::int AS n FROM messages WHERE contact_id=$1 AND direction='in' AND created_at > $2",
    [contact.id, new Date(now.getTime() - 3600_000)],
  );
  return r.rows[0].n > PHONE_LIMIT_PER_HOUR;
}

export async function consumeAiQuota(pool: pg.Pool, tenant: Tenant, now: Date): Promise<boolean> {
  const u = await pool.query(
    `INSERT INTO ai_usage (tenant_id, day, calls) SELECT $1, $2, 1 WHERE $3 > 0
     ON CONFLICT (tenant_id, day) DO UPDATE SET calls = ai_usage.calls + 1 WHERE ai_usage.calls < $3
     RETURNING calls`,
    [tenant.id, localDay(now), tenant.aiDailyLimit],
  );
  return !!u.rowCount;
}

export async function checkLimits(
  pool: pg.Pool,
  tenant: Tenant,
  contact: Contact,
  now: Date,
): Promise<'ok' | 'tenant_limit' | 'phone_limit'> {
  if (await isPhoneLimited(pool, contact, now)) return 'phone_limit';
  return (await consumeAiQuota(pool, tenant, now)) ? 'ok' : 'tenant_limit';
}
