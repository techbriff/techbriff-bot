import type { FastifyInstance } from 'fastify';
import type { Deps } from '../server.js';
import { parseWebhook, verifyMetaSignature, type WebhookItem } from '../channels/whatsapp.js';
import { getTenantByPhoneNumberId, type Tenant } from '../tenants/repo.js';
import { upsertContact, upsertBsuidContact, markInbound } from '../contacts/repo.js';
import { insertMessage, updateStatusByWamid } from '../messages/repo.js';
import { QUEUES } from '../queue.js';

// Processamento em segundo plano (R3): o webhook responde 200 logo após
// validar a assinatura (spec §6.2) e o lote é persistido/enfileirado
// depois. O conjunto `inFlight` permite aguardar esse trabalho no
// shutdown gracioso (e nos testes).
const inFlight = new Set<Promise<void>>();

function trackBackground(p: Promise<void>): void {
  const done = p.catch((e) => console.error('[webhook] falha no processamento em segundo plano', e));
  inFlight.add(done);
  done.finally(() => inFlight.delete(done));
}

/** Aguarda o processamento em segundo plano (shutdown gracioso e testes). */
export async function drainWebhookProcessing(): Promise<void> {
  await Promise.all([...inFlight]);
}

async function processItem(
  deps: Deps,
  item: WebhookItem,
  tenantFor: (pnid: string) => Promise<Tenant | null>,
): Promise<void> {
  if (item.kind === 'status') {
    await updateStatusByWamid(deps.pool, item.wamid, item.status, item.error);
    return;
  }
  const tenant = await tenantFor(item.phoneNumberId);
  if (!tenant || !tenant.active) return;
  const contact = item.from
    ? await upsertContact(deps.pool, tenant.id, item.from, item.name, item.waId, item.bsuid)
    : await upsertBsuidContact(deps.pool, tenant.id, item.bsuid!, item.name);
  const msg = await insertMessage(deps.pool, {
    tenantId: tenant.id,
    contactId: contact.id,
    direction: 'in',
    kind: 'text',
    body: item.text,
    type: item.type,
    wamid: item.wamid,
    status: 'received',
    createdAt: item.timestamp,
  });
  if (!msg.inserted) return;
  await markInbound(deps.pool, contact.id, item.timestamp);
  try {
    await deps.boss.send(
      QUEUES.inbound,
      { tenantId: tenant.id, contactId: contact.id, messageId: msg.id },
      { group: { id: contact.id } },
    );
  } catch (e) {
    // A fila está fora do ar: a mensagem fica gravada sem job e o sweeper
    // (R2) a reenfileira quando a fila voltar. Antes o webhook devolvia 500
    // e apagava a linha para a Meta reentregar; com o ack imediato, o
    // sweeper assume esse papel.
    console.error('[webhook] falha ao enfileirar inbound; sweeper vai recuperar', msg.id, e);
  }
}

async function processBatch(deps: Deps, items: WebhookItem[]): Promise<void> {
  const tenants = new Map<string, Tenant | null>();
  const tenantFor = async (pnid: string) => {
    if (!tenants.has(pnid))
      tenants.set(pnid, await getTenantByPhoneNumberId(deps.pool, deps.config.encryptionKey, pnid));
    return tenants.get(pnid)!;
  };
  // Sequencial, na ordem do lote (status depois da mensagem). Um item com
  // problema não aborta o restante do lote.
  for (const item of items) {
    try {
      await processItem(deps, item, tenantFor);
    } catch (e) {
      console.error('[webhook] falha ao processar item do lote', item.kind, e);
    }
  }
}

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
    if (
      !req.rawBody ||
      !verifyMetaSignature(req.rawBody, deps.config.metaAppSecret, typeof sig === 'string' ? sig : undefined)
    ) {
      return reply.code(401).send();
    }
    // Ack imediato (spec §6.2): o lote é processado em segundo plano.
    reply.code(200).send();
    trackBackground(processBatch(deps, parseWebhook(req.body)));
    return reply;
  });
}
