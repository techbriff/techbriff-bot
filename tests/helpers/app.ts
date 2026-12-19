import type pg from 'pg';
import { KEY } from './fixtures.js';
import type { Deps } from '../../src/server.js';
import type { Channel, SendResult } from '../../src/channels/channel.js';

export function fakeBoss() {
  const sent: { name: string; data: any; options: any }[] = [];
  return {
    sent,
    async send(name: string, data: any, options?: any) {
      sent.push({ name, data, options });
      return 'job-' + sent.length;
    },
  };
}

export function fakeChannel(result: SendResult | (() => SendResult) = { ok: true, wamid: 'wamid.out' }) {
  const calls: {
    kind: 'text' | 'template';
    to: string;
    body?: string;
    name?: string;
    language?: string;
    params?: string[];
  }[] = [];
  let n = 0;
  const res = () => {
    const r = typeof result === 'function' ? result() : result;
    return r.ok ? { ok: true as const, wamid: r.wamid + '.' + Math.random().toString(36).slice(2) + '.' + ++n } : r;
  };
  const ch: Channel & { calls: typeof calls } = {
    calls,
    async sendText(_c, to, body) {
      calls.push({ kind: 'text', to, body });
      return res();
    },
    async sendTemplate(_c, to, name, language, params) {
      calls.push({ kind: 'template', to, name, language, params });
      return res();
    },
  };
  return ch;
}

export function makeDeps(pool: pg.Pool, over: Partial<Deps> = {}): Deps {
  return {
    pool,
    config: {
      port: 0,
      databaseUrl: '',
      encryptionKey: KEY,
      metaAppSecret: 'meta-secret',
      metaVerifyToken: 'verify-me',
      waGraphVersion: 'v23.0',
      geminiApiKey: 'g',
      geminiModel: 'test-model',
      adminToken: 'admin-token',
    },
    boss: fakeBoss() as any,
    channel: fakeChannel(),
    ai: { model: 'test-model', chat: async () => ({ ok: true, text: 'ok', toolCalls: [], tokensIn: 0, tokensOut: 0 }) },
    now: () => new Date('2026-11-09T15:00:00Z'),
    ...over,
  };
}
