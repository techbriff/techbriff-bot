import { describe, it, expect } from 'vitest';
import { signSha256, verifySha256 } from '../../src/lib/hmac.js';

describe('hmac', () => {
  const body = '{"a":1}';
  it('accepts its own signature', () => {
    expect(signSha256(body, 's')).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySha256(body, 's', signSha256(body, 's'))).toBe(true);
  });
  it('rejects missing, unprefixed or foreign signatures', () => {
    expect(verifySha256(body, 's', undefined)).toBe(false);
    expect(verifySha256(body, 's', signSha256(body, 's').slice(7))).toBe(false);
    expect(verifySha256(body, 's', signSha256('{"a":2}', 's'))).toBe(false);
    expect(verifySha256(body, 's', 'sha256=zz')).toBe(false);
  });
});
