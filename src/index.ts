import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { createQueue, QUEUES } from './queue.js';
import { buildServer, type Deps } from './server.js';
import { createWhatsAppChannel } from './channels/whatsapp.js';
import { createGeminiClient } from './ai/gemini.js';
import { handleNotify } from './notifier/worker.js';
import { handleInbound } from './conversation/worker.js';
import { runRetention } from './admin/retention.js';
import { runSweeper } from './admin/sweeper.js';
import { sendFailuresDigest } from './admin/digest.js';
import { drainWebhookProcessing } from './webhooks/routes.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
await migrate(pool);
const boss = await createQueue(config.databaseUrl);

const deps: Deps = {
  pool,
  config,
  boss,
  channel: createWhatsAppChannel({ graphVersion: config.waGraphVersion }),
  ai: createGeminiClient({ apiKey: config.geminiApiKey, model: config.geminiModel }),
  now: () => new Date(),
};

await boss.work(QUEUES.notify, { localConcurrency: 4, groupConcurrency: 1, includeMetadata: true }, async (jobs) => {
  for (const job of jobs) {
    await handleNotify(deps, job.data as { eventRowId: string }, { lastAttempt: job.retryCount >= job.retryLimit });
  }
});

await boss.work<{ tenantId: string; contactId: string; messageId: string }>(
  QUEUES.inbound,
  { localConcurrency: 4, groupConcurrency: 1 },
  async (jobs) => {
    for (const job of jobs) await handleInbound(deps, job.data);
  },
);

await boss.work(QUEUES.retention, async () => runRetention(pool, new Date()));
await boss.schedule(QUEUES.retention, '0 3 * * *', null, { tz: 'America/Sao_Paulo' });

// R2: recupera claims travados e trabalho órfão a cada 5 min (morte do
// processo entre o claim e a conclusão, ou entre o INSERT e o enqueue).
await boss.work(QUEUES.sweeper, async () => {
  const r = await runSweeper(pool, boss, new Date());
  if (r.inboundReleased || r.eventsRecovered || r.orphanEventsRequeued || r.orphanInboundRequeued) {
    console.log('[sweeper]', r);
  }
});
await boss.schedule(QUEUES.sweeper, '*/5 * * * *', null, { tz: 'America/Sao_Paulo' });

// R6: resumo diário de falhas (08:00). Só envia se houver falhas ou
// tenant sem handoff com erros de IA; sem ALERT_WEBHOOK_URL, só loga.
await boss.work(QUEUES.digest, async () => {
  const r = await sendFailuresDigest(pool, config, new Date());
  console.log('[digest]', r.sent ? 'enviado' : `não enviado: ${r.reason}`);
});
await boss.schedule(QUEUES.digest, '0 8 * * *', null, { tz: 'America/Sao_Paulo' });

const app = buildServer(deps);
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`techbriff-bot ouvindo na porta ${config.port}`);

const shutdown = async () => {
  await app.close();
  // Aguarda o processamento em segundo plano do webhook (R3), com teto
  // para não travar o deploy se o banco estiver lento.
  await Promise.race([drainWebhookProcessing(), new Promise((r) => setTimeout(r, 15_000))]);
  await boss.stop({ graceful: true, timeout: 20_000 });
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
