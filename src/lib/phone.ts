import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

// Celulares brasileiros antigos (e muitos wa_id da Meta) vêm sem o 9º dígito:
// 55 + DDD + 8 dígitos começando com 6-9. Inserimos o 9 para chegar à forma canônica.
function fixBrazilMobile(digits: string): string {
  if (digits.length === 12 && digits.startsWith('55') && /[6-9]/.test(digits[4]!)) {
    return digits.slice(0, 4) + '9' + digits.slice(4);
  }
  return digits;
}

export function normalizePhone(raw: string, defaultCountry: CountryCode = 'BR'): string | null {
  const s = raw.trim();
  if (!/\d/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  const candidates = s.startsWith('+') ? ['+' + fixBrazilMobile(digits)] : [s, '+' + fixBrazilMobile(digits)];
  for (const c of candidates) {
    const p = parsePhoneNumberFromString(c, defaultCountry);
    if (!p) continue;
    const canonical = p.countryCallingCode === '55' ? '+' + fixBrazilMobile(p.number.slice(1)) : p.number;
    const q = parsePhoneNumberFromString(canonical);
    if (q?.isValid()) return q.number;
  }
  return null;
}
