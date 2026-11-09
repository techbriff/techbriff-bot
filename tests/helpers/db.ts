import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { migrate } from '../../src/db/migrate.js';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';

export async function startTestDb() {
  const name = 'test_' + randomBytes(6).toString('hex');
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + name;
  const url = u.toString();
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  await migrate(pool);
  return {
    pool,
    url,
    async stop() {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

export async function truncateAll(pool: pg.Pool) {
  await pool.query(
    'TRUNCATE tenants, contacts, events, messages, templates, ai_logs, ai_usage RESTART IDENTITY CASCADE',
  );
}
