import { PgBoss } from 'pg-boss';

export const QUEUES = { notify: 'notify', inbound: 'inbound', retention: 'retention' } as const;

export async function createQueue(url: string): Promise<PgBoss> {
  const boss = new PgBoss({ connectionString: url });
  boss.on('error', (e) => console.error('[pg-boss]', e));
  await boss.start();
  for (const name of [QUEUES.notify, QUEUES.inbound, QUEUES.retention]) {
    await boss.createQueue(name, { retryLimit: 5, retryBackoff: true, retryDelay: 5 });
  }
  return boss;
}
