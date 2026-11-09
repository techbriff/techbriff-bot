import { describe, it, expect } from 'vitest';
import { encrypt, decrypt } from '../../src/lib/crypto.js';

const k = Buffer.alloc(32, 7);

describe('crypto', () => {
  it('round-trips', () => {
    expect(decrypt(encrypt('abc', k), k)).toBe('abc');
  });
  it('uses a random IV', () => {
    expect(encrypt('abc', k)).not.toBe(encrypt('abc', k));
  });
  it('fails with the wrong key', () => {
    expect(() => decrypt(encrypt('abc', k), Buffer.alloc(32, 8))).toThrow();
  });
});
