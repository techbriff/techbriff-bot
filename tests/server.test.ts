import { describe, it, expect } from 'vitest';
import { buildServer } from '../src/server.js';

const deps = {
  pool: {} as any,
  config: {} as any,
  boss: {} as any,
  channel: {} as any,
  ai: {} as any,
  now: () => new Date(),
};

describe('server', () => {
  it('GET /health', async () => {
    const app = buildServer(deps);
    const r = await app.inject({ url: '/health' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });

  it('keeps the raw JSON body', async () => {
    const app = buildServer(deps);
    app.post('/echo', async (req) => ({ raw: req.rawBody?.toString('utf8'), parsed: req.body }));
    const payload = '{"a": 1,  "b":"ç"}';
    const r = await app.inject({
      method: 'POST',
      url: '/echo',
      payload,
      headers: { 'content-type': 'application/json' },
    });
    expect(r.json()).toEqual({ raw: payload, parsed: { a: 1, b: 'ç' } });
  });

  it('answers 400 to invalid JSON', async () => {
    const app = buildServer(deps);
    app.post('/echo', async () => ({}));
    const r = await app.inject({
      method: 'POST',
      url: '/echo',
      payload: '{x',
      headers: { 'content-type': 'application/json' },
    });
    expect(r.statusCode).toBe(400);
  });
});
