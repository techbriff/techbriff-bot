import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = {
  DATABASE_URL: 'postgres://x',
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  META_APP_SECRET: 's',
  META_VERIFY_TOKEN: 'v',
  GEMINI_API_KEY: 'g',
  GEMINI_MODEL: 'm',
  ADMIN_TOKEN: 'a',
};

describe('loadConfig', () => {
  it('rejects missing DATABASE_URL naming the variable', () => {
    const { DATABASE_URL, ...env } = base;
    expect(() => loadConfig(env)).toThrow(/DATABASE_URL/);
  });

  it('rejects ENCRYPTION_KEY that is not 32 bytes', () => {
    expect(() => loadConfig({ ...base, ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') })).toThrow(
      /ENCRYPTION_KEY/,
    );
  });

  it('defaults waGraphVersion to v25.0 and port to 3000', () => {
    const c = loadConfig(base);
    expect(c.waGraphVersion).toBe('v25.0');
    expect(c.port).toBe(3000);
    expect(c.encryptionKey.length).toBe(32);
  });
});
