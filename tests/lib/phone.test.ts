import { describe, it, expect } from 'vitest';
import { normalizePhone } from '../../src/lib/phone.js';

describe('normalizePhone', () => {
  it.each(['(11) 99999-9999', '11999999999', '5511999999999', '+55 11 99999-9999'])('%s -> +5511999999999', (raw) => {
    expect(normalizePhone(raw)).toBe('+5511999999999');
  });
  it('returns null for garbage', () => {
    expect(normalizePhone('abc')).toBeNull();
  });
});
