import type pg from 'pg';
import { encrypt, decrypt } from '../lib/crypto.js';

export type AppType = 'nham' | 'habitae' | 'vision';

export type Tenant = {
  id: string;
  name: string;
  appType: AppType;
  waPhoneNumberId: string;
  waWabaId: string;
  waAccessToken: string;
  appApiUrl: string;
  appApiKey: string;
  appWebhookSecret: string;
  faq: string;
  handoffPhone: string | null;
  aiDailyLimit: number;
  active: boolean;
};

function map(r: any, key: Buffer): Tenant {
  return {
    id: r.id,
    name: r.name,
    appType: r.app_type,
    waPhoneNumberId: r.wa_phone_number_id,
    waWabaId: r.wa_waba_id,
    waAccessToken: decrypt(r.wa_access_token, key),
    appApiUrl: r.app_api_url,
    appApiKey: decrypt(r.app_api_key, key),
    appWebhookSecret: decrypt(r.app_webhook_secret, key),
    faq: r.faq,
    handoffPhone: r.handoff_phone,
    aiDailyLimit: r.ai_daily_limit,
    active: r.active,
  };
}

export async function createTenant(pool: pg.Pool, key: Buffer, t: Omit<Tenant, 'id'>): Promise<Tenant> {
  const r = await pool.query(
    `INSERT INTO tenants (name, app_type, wa_phone_number_id, wa_waba_id, wa_access_token, app_api_url,
       app_api_key, app_webhook_secret, faq, handoff_phone, ai_daily_limit, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [t.name, t.appType, t.waPhoneNumberId, t.waWabaId, encrypt(t.waAccessToken, key), t.appApiUrl,
      encrypt(t.appApiKey, key), encrypt(t.appWebhookSecret, key), t.faq, t.handoffPhone, t.aiDailyLimit, t.active],
  );
  return map(r.rows[0], key);
}

export async function getTenant(pool: pg.Pool, key: Buffer, id: string): Promise<Tenant | null> {
  const r = await pool.query('SELECT * FROM tenants WHERE id::text = $1', [id]);
  return r.rows[0] ? map(r.rows[0], key) : null;
}

export async function getTenantByPhoneNumberId(pool: pg.Pool, key: Buffer, phoneNumberId: string): Promise<Tenant | null> {
  const r = await pool.query('SELECT * FROM tenants WHERE wa_phone_number_id = $1', [phoneNumberId]);
  return r.rows[0] ? map(r.rows[0], key) : null;
}
