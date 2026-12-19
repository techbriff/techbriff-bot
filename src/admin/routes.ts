import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import type { Deps } from '../server.js';
import { createTenant, getTenant, updateTenant, listTenants, type Tenant } from '../tenants/repo.js';
import { upsertTemplate } from '../notifier/templates.js';
import { EVENT_TYPES } from '../ingest/events.js';
import { normalizePhone } from '../lib/phone.js';
import { sendFailuresDigest } from './digest.js';

const tenantBody = z.object({
  name: z.string().min(1),
  appType: z.enum(['nham', 'habitae', 'vision']),
  waPhoneNumberId: z.string().min(1),
  waWabaId: z.string().min(1),
  waAccessToken: z.string().min(1),
  appApiUrl: z.string().url(),
  appApiKey: z.string().min(1),
  appWebhookSecret: z.string().min(16),
  faq: z.string().default(''),
  handoffPhone: z.string().nullable().default(null),
  aiDailyLimit: z.number().int().min(0).default(500),
  active: z.boolean().default(true),
});

const tenantPatch = z
  .object({
    name: z.string().min(1),
    appType: z.enum(['nham', 'habitae', 'vision']),
    waPhoneNumberId: z.string().min(1),
    waWabaId: z.string().min(1),
    waAccessToken: z.string().min(1),
    appApiUrl: z.string().url(),
    appApiKey: z.string().min(1),
    appWebhookSecret: z.string().min(16),
    faq: z.string(),
    handoffPhone: z.string().nullable(),
    aiDailyLimit: z.number().int().min(0),
    active: z.boolean(),
  })
  .partial()
  .strict();

const templateBody = z.object({
  waTemplateName: z.string().min(1),
  language: z.string().min(2).default('pt_BR'),
  variables: z.array(z.string().min(1)).default([]),
  fallbackText: z.string().min(1),
});

function publicTenant(t: Tenant) {
  const { waAccessToken, appApiKey, appWebhookSecret, ...rest } = t;
  // R4 (variante não-quebrante): sinaliza tenants sem telefone de handoff
  // em vez de exigir o campo no cadastro.
  return { ...rest, handoffMissing: t.handoffPhone === null };
}

export function adminRoutes(app: FastifyInstance, deps: Deps) {
  app.register(async (admin) => {
    admin.addHook('onRequest', async (req, reply) => {
      const expected = Buffer.from(`Bearer ${deps.config.adminToken}`);
      const got = Buffer.from(String(req.headers.authorization ?? ''));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.code(401).send();
    });

    admin.post('/admin/tenants', async (req, reply) => {
      const p = tenantBody.safeParse(req.body);
      if (!p.success)
        return reply.code(422).send({ error: 'payload_invalido', issues: p.error.issues.map((i) => i.path.join('.')) });
      let handoffPhone: string | null = null;
      if (p.data.handoffPhone) {
        handoffPhone = normalizePhone(p.data.handoffPhone);
        if (!handoffPhone) return reply.code(422).send({ error: 'handoffPhone_invalido' });
      }
      try {
        const t = await createTenant(deps.pool, deps.config.encryptionKey, { ...p.data, handoffPhone });
        return reply.code(201).send(publicTenant(t));
      } catch (e: any) {
        if (e?.code === '23505') return reply.code(409).send({ error: 'waPhoneNumberId_ja_cadastrado' });
        throw e;
      }
    });

    admin.get('/admin/tenants', async () => ({
      items: (await listTenants(deps.pool, deps.config.encryptionKey)).map(publicTenant),
    }));

    admin.patch('/admin/tenants/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const p = tenantPatch.safeParse(req.body ?? {});
      if (!p.success)
        return reply.code(422).send({ error: 'payload_invalido', issues: p.error.issues.map((i) => i.path.join('.')) });
      const patch = { ...p.data };
      if (patch.handoffPhone) {
        const n = normalizePhone(patch.handoffPhone);
        if (!n) return reply.code(422).send({ error: 'handoffPhone_invalido' });
        patch.handoffPhone = n;
      }
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'tenant_nao_encontrado' });
      try {
        const t = await updateTenant(deps.pool, deps.config.encryptionKey, id, patch);
        if (!t) return reply.code(404).send({ error: 'tenant_nao_encontrado' });
        return publicTenant(t);
      } catch (e: any) {
        if (e?.code === '23505') return reply.code(409).send({ error: 'waPhoneNumberId_ja_cadastrado' });
        throw e;
      }
    });

    admin.put('/admin/tenants/:id/templates/:eventType', async (req, reply) => {
      const { id, eventType } = req.params as { id: string; eventType: string };
      const tenant = /^[0-9a-f-]{36}$/i.test(id) ? await getTenant(deps.pool, deps.config.encryptionKey, id) : null;
      if (!tenant) return reply.code(404).send({ error: 'tenant_nao_encontrado' });
      if (!EVENT_TYPES[tenant.appType].includes(eventType)) return reply.code(422).send({ error: 'tipo_desconhecido' });
      const p = templateBody.safeParse(req.body);
      if (!p.success) return reply.code(422).send({ error: 'payload_invalido' });
      await upsertTemplate(deps.pool, tenant.id, { eventType, ...p.data });
      return reply.code(204).send();
    });

    admin.get('/admin/failures', async (req) => {
      const q = req.query as { tenantId?: string; limit?: string; offset?: string; since?: string; until?: string };
      const limit = Math.min(Math.max(parseInt(q.limit ?? '50', 10) || 50, 1), 200);
      const offset = Math.max(parseInt(q.offset ?? '0', 10) || 0, 0);
      // Datas inválidas são ignoradas (tratadas como ausentes).
      const since = q.since && !Number.isNaN(Date.parse(q.since)) ? new Date(q.since) : null;
      const until = q.until && !Number.isNaN(Date.parse(q.until)) ? new Date(q.until) : null;
      const tenantId = q.tenantId ?? null;
      const r = await deps.pool.query(
        `SELECT * FROM (
           SELECT 'event' AS kind, id, tenant_id, type AS detail, error, created_at FROM events
             WHERE status = 'failed' AND ($1::text IS NULL OR tenant_id::text = $1)
               AND ($4::timestamptz IS NULL OR created_at >= $4)
               AND ($5::timestamptz IS NULL OR created_at <= $5)
           UNION ALL
           SELECT 'message', id, tenant_id, COALESCE(template_name, left(body, 80)), error, created_at FROM messages
             WHERE status = 'failed' AND ($1::text IS NULL OR tenant_id::text = $1)
               AND ($4::timestamptz IS NULL OR created_at >= $4)
               AND ($5::timestamptz IS NULL OR created_at <= $5)
         ) x ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [tenantId, limit, offset, since?.toISOString() ?? null, until?.toISOString() ?? null],
      );
      return {
        items: r.rows.map((x) => ({
          kind: x.kind,
          id: x.id,
          tenantId: x.tenant_id,
          detail: x.detail,
          error: x.error,
          createdAt: x.created_at,
        })),
        limit,
        offset,
      };
    });

    // R6: dispara o resumo de falhas manualmente (também roda todo dia às 08:00).
    admin.post('/admin/digest/run', async () => {
      const r = await sendFailuresDigest(deps.pool, deps.config, deps.now());
      return { sent: r.sent, reason: r.reason, digest: r.digest };
    });
  });
}
