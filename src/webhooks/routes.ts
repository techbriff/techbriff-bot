import type { FastifyInstance } from 'fastify';
import type { Deps } from '../server.js';
import { parseWebhook, verifyMetaSignature } from '../channels/whatsapp.js';
import { getTenantByPhoneNumberId, type Tenant } from '../tenants/repo.js';
import { upsertContact, markInbound } from '../contacts/repo.js';
import { insertMessage, updateStatusByWamid } from '../messages/repo.js';
import { QUEUES } from '../queue.js';

export function webhookRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === deps.config.metaVerifyToken) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    return reply.code(403).send();
  });

  app.post('/webhooks/whatsapp', async (req, reply) => {
    const sig = req.headers['x-hub-signature-256'];
    if (!req.rawBody || !verifyMetaSignature(req.rawBody, deps.config.metaAppSecret, typeof sig === 'string' ? sig : undefined)) {
      return reply.code(401).send();
    }
    const tenants = new Map<string, Tenant | null>();
    const tenantFor = async (pnid: string) => {
      if (!tenants.has(pnid)) tenants.set(pnid, await getTenantByPhoneNumberId(deps.pool, deps.config.encryptionKey, pnid));
      return tenants.get(pnid)!;
    };

    for (const item of parseWebhook(req.body)) {
      if (item.kind === 'status') {
        await updateStatusByWamid(deps.pool, item.wamid, item.status, item.error);
        continue;
      }
      const tenant = await tenantFor(item.phoneNumberId);
      if (!tenant || !tenant.active) continue;
      const contact = await upsertContact(deps.pool, tenant.id, item.from, item.name, item.waId);
      const msg = await insertMessage(deps.pool, {
        tenantId: tenant.id, contactId: contact.id, direction: 'in', kind: 'text', body: item.text, type: item.type,
        wamid: item.wamid, status: 'received', createdAt: item.timestamp,
      });
      if (!msg.inserted) continue;
      await markInbound(deps.pool, contact.id, item.timestamp);
      try {
        await deps.boss.send(
          QUEUES.inbound,
          { tenantId: tenant.id, contactId: contact.id, messageId: msg.id },
          { group: { id: contact.id } },
        );
      } catch {
        await deps.pool.query('DELETE FROM messages WHERE id = $1', [msg.id]).catch(() => {});
        return reply.code(500).send();
      }
    }
    return reply.code(200).send();
  });
}
