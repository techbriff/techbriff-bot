import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from './helpers/db.js';
import { createQueue, QUEUES } from '../src/queue.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => { db = await startTestDb(); });
afterAll(async () => { await db.stop(); });

describe('createQueue', () => {
  it('creates the queues with retries', async () => {
    const boss = await createQueue(db.url);
    try {
      const q = await boss.getQueue(QUEUES.notify);
      expect(q?.retryLimit).toBe(5);
      expect(q?.retryBackoff).toBe(true);
      expect((await boss.getQueue(QUEUES.inbound))?.retryLimit).toBe(2);
    } finally {
      await boss.stop({ graceful: false, wait: true });
    }
  });
});
