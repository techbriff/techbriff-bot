import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

export function normalizePhone(raw: string, defaultCountry: CountryCode = 'BR'): string | null {
  const s = raw.trim();
  const candidates = s.startsWith('+') ? [s] : [s, '+' + s.replace(/\D/g, '')];
  for (const c of candidates) {
    const p = parsePhoneNumberFromString(c, defaultCountry);
    if (p?.isValid()) return p.number;
  }
  return null;
}
