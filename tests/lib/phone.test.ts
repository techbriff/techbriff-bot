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

describe('normalizePhone — Brazilian 9th digit', () => {
  it.each(['554188887777', '+554188887777', '(41) 8888-7777', '5541988887777'])('%s -> +5541988887777', (raw) => {
    expect(normalizePhone(raw)).toBe('+5541988887777');
  });
  it('keeps landlines as they are', () => {
    expect(normalizePhone('(11) 3333-4444')).toBe('+551133334444');
  });
});
