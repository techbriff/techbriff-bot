import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../server.js';
import { getTenant } from '../tenants/repo.js';
import { verifySha256 } from '../lib/hmac.js';
import { normalizePhone } from '../lib/phone.js';
import { QUEUES, notifyGroupId } from '../queue.js';
import { EVENT_TYPES } from './events.js';

export { EVENT_TYPES };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const body = z.object({
  eventId: z.string().min(1).max(200),
  type: z.string().min(1),
  phone: z.string().min(1),
  occurredAt: z.string().optional(),
  optIn: z.boolean().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});

export function ingestRoutes(app: FastifyInstance, deps: Deps) {
  app.post('/events', async (req, reply) => {
    const tenantId = String(req.headers['x-techbriff-tenant'] ?? '');
    const tenant = UUID.test(tenantId) ? await getTenant(deps.pool, deps.config.encryptionKey, tenantId) : null;
    if (!tenant || !tenant.active) return reply.code(401).send({ error: 'tenant_invalido' });
    const sig = req.headers['x-techbriff-signature'];
    if (
      !req.rawBody ||
      !verifySha256(req.rawBody, tenant.appWebhookSecret, typeof sig === 'string' ? sig : undefined)
    ) {
      return reply.code(401).send({ error: 'assinatura_invalida' });
    }

    const parsed = body.safeParse(req.body);
    if (!parsed.success)
      return reply
        .code(422)
        .send({ error: 'payload_invalido', issues: parsed.error.issues.map((i) => i.path.join('.')) });
    const ev = parsed.data;
    if (!EVENT_TYPES[tenant.appType].includes(ev.type)) return reply.code(422).send({ error: 'tipo_desconhecido' });
    const phone = normalizePhone(ev.phone);
    if (!phone) return reply.code(422).send({ error: 'telefone_invalido' });

    const r = await deps.pool.query(
      `INSERT INTO events (tenant_id, event_id, type, payload) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, event_id) DO NOTHING RETURNING id`,
      [tenant.id, ev.eventId, ev.type, { ...ev, phone }],
    );
    if (r.rows[0]) {
      try {
        // Grupo por tenant + telefone (R5): os avisos do mesmo cliente são
        // processados um por vez, na ordem de publicação.
        await deps.boss.send(
          QUEUES.notify,
          { eventRowId: r.rows[0].id },
          { group: { id: notifyGroupId(tenant.id, phone) } },
        );
      } catch {
        await deps.pool.query('DELETE FROM events WHERE id = $1', [r.rows[0].id]).catch(() => {});
        return reply.code(503).send({ error: 'indisponivel_tente_novamente' });
      }
    }
    return reply.code(202).send({ accepted: true });
  });
}
