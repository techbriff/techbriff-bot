import { PgBoss } from 'pg-boss';

export const QUEUES = {
  notify: 'notify',
  inbound: 'inbound',
  retention: 'retention',
  sweeper: 'sweeper',
  digest: 'digest',
} as const;

/**
 * Grupo de ordenação dos avisos (R5): jobs do mesmo tenant + telefone são
 * processados um por vez, na ordem de publicação, para os avisos chegarem
 * na ordem certa. O mesmo id é usado no ingest, no sweeper e no worker.
 */
export function notifyGroupId(tenantId: string, phone: string): string {
  return `${tenantId}:${phone}`;
}

export async function createQueue(url: string): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString: url, max: 3 });
  boss.on('error', (e) => console.error('[pg-boss]', e));
  await boss.start();
  await boss.createQueue(QUEUES.notify, { retryLimit: 5, retryBackoff: true, retryDelay: 5 });
  // Respostas ficam velhas rápido; poucas tentativas e handler idempotente.
  await boss.createQueue(QUEUES.inbound, { retryLimit: 2, retryBackoff: true, retryDelay: 2 });
  await boss.createQueue(QUEUES.retention, { retryLimit: 1 });
  await boss.createQueue(QUEUES.sweeper, { retryLimit: 1 });
  await boss.createQueue(QUEUES.digest, { retryLimit: 1 });
  return boss;
}
