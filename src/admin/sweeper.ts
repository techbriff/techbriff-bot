import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { QUEUES, notifyGroupId } from '../queue.js';

// Um claim é considerado travado quando o worker que o pegou não concluiu
// dentro do lease. O processamento mais longo (resposta da IA, com o
// deadline global da R9) leva no máximo ~60 s, então 5 min é folga segura.
export const CLAIM_LEASE_MS = 5 * 60_000;

export type SweeperResult = {
  inboundReleased: number;
  inboundRequeued: number;
  eventsRecovered: number;
  eventsRequeued: number;
  orphanEventsRequeued: number;
  orphanInboundRequeued: number;
};

function notifyGroup(tenantId: string, phone: string | null): string {
  return phone ? notifyGroupId(tenantId, phone) : tenantId;
}

/**
 * Recupera trabalho perdido por morte do processo (achados 3.2 e 3.3):
 * claims travados e linhas órfãs sem job na fila. Roda a cada 5 min.
 * O reenfileiramento é seguro contra duplicação: o claim do inbound
 * (handled_at) e o claim do notify (status='received') fazem um eventual
 * job duplicado desistir sem efeito.
 */
export async function runSweeper(pool: pg.Pool, boss: PgBoss, now: Date): Promise<SweeperResult> {
  const staleSince = new Date(now.getTime() - CLAIM_LEASE_MS);
  const result: SweeperResult = {
    inboundReleased: 0,
    inboundRequeued: 0,
    eventsRecovered: 0,
    eventsRequeued: 0,
    orphanEventsRequeued: 0,
    orphanInboundRequeued: 0,
  };

  // 1. Claims de inbound travados: o worker morreu depois do claim e antes
  // da resposta. Devolve o claim, mas só se o cliente não recebeu nenhuma
  // resposta enviada depois do claim — não re-responder o que já foi respondido.
  const stuckInbound = await pool.query(
    `UPDATE messages SET handled_at = NULL
     WHERE direction = 'in' AND handled_at IS NOT NULL AND handled_at < $1
       AND NOT EXISTS (
         SELECT 1 FROM messages o
         WHERE o.contact_id = messages.contact_id AND o.direction = 'out'
           AND o.status = 'sent' AND o.created_at >= messages.handled_at
       )
     RETURNING id, tenant_id, contact_id`,
    [staleSince],
  );
  result.inboundReleased = stuckInbound.rowCount ?? 0;
  const releasedIds = new Set(stuckInbound.rows.map((r: any) => r.id));
  for (const m of stuckInbound.rows) {
    try {
      await boss.send(
        QUEUES.inbound,
        { tenantId: m.tenant_id, contactId: m.contact_id, messageId: m.id },
        { group: { id: m.contact_id } },
      );
      result.inboundRequeued++;
    } catch (e) {
      console.error('[sweeper] falha ao reenfileirar inbound', m.id, e);
    }
  }

  // 2. Eventos travados em 'sending': o worker morreu depois da reserva e
  // antes do finish(). Devolve para 'received' e reenfileira.
  const stuckEvents = await pool.query(
    `UPDATE events SET status = 'received', sending_since = NULL
     WHERE status = 'sending' AND sending_since < $1
     RETURNING id, tenant_id, payload`,
    [staleSince],
  );
  result.eventsRecovered = stuckEvents.rowCount ?? 0;
  for (const ev of stuckEvents.rows) {
    try {
      await boss.send(
        QUEUES.notify,
        { eventRowId: ev.id },
        { group: { id: notifyGroup(ev.tenant_id, ev.payload?.phone ?? null) } },
      );
      result.eventsRequeued++;
    } catch (e) {
      console.error('[sweeper] falha ao reenfileirar evento', ev.id, e);
    }
  }

  // 3. Eventos órfãos: gravados como 'received' sem job na fila (o processo
  // morreu entre o INSERT e o boss.send). Reenfileira. Eventos recuperados
  // no passo 2 já foram reenfileirados e ficam de fora daqui.
  const recoveredIds = new Set(stuckEvents.rows.map((r: any) => r.id));
  const orphanEvents = await pool.query(
    'SELECT id, tenant_id, payload FROM events WHERE status = $1 AND created_at < $2',
    ['received', staleSince],
  );
  for (const ev of orphanEvents.rows) {
    if (recoveredIds.has(ev.id)) continue;
    try {
      await boss.send(
        QUEUES.notify,
        { eventRowId: ev.id },
        { group: { id: notifyGroup(ev.tenant_id, ev.payload?.phone ?? null) } },
      );
      result.orphanEventsRequeued++;
    } catch (e) {
      console.error('[sweeper] falha ao reenfileirar evento órfão', ev.id, e);
    }
  }

  // 4. Mensagens inbound órfãs: gravadas sem handled_at e sem job na fila.
  // Mensagens liberadas no passo 1 já foram reenfileiradas e ficam de fora.
  const orphanInbound = await pool.query(
    `SELECT id, tenant_id, contact_id FROM messages
     WHERE direction = 'in' AND handled_at IS NULL AND created_at < $1`,
    [staleSince],
  );
  for (const m of orphanInbound.rows) {
    if (releasedIds.has(m.id)) continue;
    try {
      await boss.send(
        QUEUES.inbound,
        { tenantId: m.tenant_id, contactId: m.contact_id, messageId: m.id },
        { group: { id: m.contact_id } },
      );
      result.orphanInboundRequeued++;
    } catch (e) {
      console.error('[sweeper] falha ao reenfileirar inbound órfão', m.id, e);
    }
  }

  return result;
}
