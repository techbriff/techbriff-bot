import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { Config } from './config.js';
import type { Channel } from './channels/channel.js';
import type { AiClient } from './ai/types.js';
import { ingestRoutes } from './ingest/routes.js';
import { webhookRoutes } from './webhooks/routes.js';
import { adminRoutes } from './admin/routes.js';

export type Deps = {
  pool: pg.Pool;
  config: Config;
  boss: PgBoss;
  channel: Channel;
  ai: AiClient;
  now: () => Date;
};

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function buildServer(deps: Deps): FastifyInstance {
  // Log estruturado mínimo (R6): antes as falhas só existiam se alguém
  // abrisse /admin/failures; agora erros do servidor ficam no log.
  const app = Fastify({ logger: true, bodyLimit: 1024 * 1024 });

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse((body as Buffer).toString('utf8')));
    } catch {
      const err = new Error('JSON inválido') as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.get('/health', async () => ({ ok: true }));
  ingestRoutes(app, deps);
  webhookRoutes(app, deps);
  adminRoutes(app, deps);

  return app;
}
