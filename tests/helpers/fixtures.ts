import type pg from 'pg';
import { createTenant, type Tenant } from '../../src/tenants/repo.js';

export const KEY = Buffer.alloc(32, 3);

export function tenantInput(over: Partial<Omit<Tenant, 'id'>> = {}): Omit<Tenant, 'id'> {
  return {
    name: 'Pizzaria Teste',
    appType: 'nham',
    waPhoneNumberId: 'pn_' + Math.random().toString(36).slice(2),
    waWabaId: 'waba_1',
    waAccessToken: 'token-secreto',
    appApiUrl: 'https://app.test',
    appApiKey: 'app-key',
    appWebhookSecret: 'hook-secret-0123456',
    faq: 'Abrimos das 18h às 23h.',
    handoffPhone: '+5511988887777',
    aiDailyLimit: 500,
    active: true,
    ...over,
  };
}

export function makeTenant(pool: pg.Pool, over: Partial<Omit<Tenant, 'id'>> = {}) {
  return createTenant(pool, KEY, tenantInput(over));
}
