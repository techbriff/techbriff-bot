import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import {
  upsertContact,
  upsertBsuidContact,
  recipient,
  markInbound,
  setHuman,
  isWindowOpen,
  isHuman,
  type Contact,
} from '../../src/contacts/repo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

const H = 3600_000;
const now = new Date('2026-11-09T12:00:00Z');
const c = (o: Partial<Contact>): Contact => ({
  id: 'x',
  tenantId: 't',
  phone: '+55',
  name: null,
  optedInAt: null,
  lastInboundAt: null,
  mode: 'bot',
  humanUntil: null,
  ...o,
});

describe('contacts repo', () => {
  it('upsert returns the same contact for the same phone', async () => {
    const t = await makeTenant(db.pool);
    const a = await upsertContact(db.pool, t.id, '+5511999999999', 'Ana');
    const b = await upsertContact(db.pool, t.id, '+5511999999999');
    expect(b.id).toBe(a.id);
    expect(b.name).toBe('Ana');
  });

  it('upsertBsuidContact cria contato sem telefone e reutiliza pelo BSUID', async () => {
    const t = await makeTenant(db.pool);
    const a = await upsertBsuidContact(db.pool, t.id, 'BR.13491208655302741918', 'Ana');
    const b = await upsertBsuidContact(db.pool, t.id, 'BR.13491208655302741918');
    expect(b.id).toBe(a.id);
    expect(a.phone).toBeNull();
    expect(a.bsuid).toBe('BR.13491208655302741918');
    expect(b.name).toBe('Ana');
    expect(recipient(a)).toBe('BR.13491208655302741918');
  });

  it('upsertContact grava o BSUID junto do telefone e recipient prefere telefone', async () => {
    const t = await makeTenant(db.pool);
    const a = await upsertContact(db.pool, t.id, '+5511999999996', 'Ana', '5511999999996', 'BR.999');
    expect(a.bsuid).toBe('BR.999');
    expect(recipient(a)).toBe('+5511999999996');
  });

  it('markInbound sets last inbound and opt-in', async () => {
    const t = await makeTenant(db.pool);
    const a = await upsertContact(db.pool, t.id, '+5511999999998');
    await markInbound(db.pool, a.id, now);
    const b = await upsertContact(db.pool, t.id, '+5511999999998');
    expect(b.lastInboundAt?.toISOString()).toBe(now.toISOString());
    expect(b.optedInAt?.toISOString()).toBe(now.toISOString());
  });

  it('setHuman sets mode and until', async () => {
    const t = await makeTenant(db.pool);
    const a = await upsertContact(db.pool, t.id, '+5511999999997');
    await setHuman(db.pool, a.id, new Date(now.getTime() + 12 * H));
    const b = await upsertContact(db.pool, t.id, '+5511999999997');
    expect(isHuman(b, now)).toBe(true);
  });

  it('isWindowOpen respects 24h', () => {
    expect(isWindowOpen(c({ lastInboundAt: new Date(now.getTime() - 24 * H + 60_000) }), now)).toBe(true);
    expect(isWindowOpen(c({ lastInboundAt: new Date(now.getTime() - 24 * H - 60_000) }), now)).toBe(false);
    expect(isWindowOpen(c({}), now)).toBe(false);
  });

  it('isHuman expires', () => {
    expect(isHuman(c({ mode: 'human', humanUntil: new Date(now.getTime() + H) }), now)).toBe(true);
    expect(isHuman(c({ mode: 'human', humanUntil: new Date(now.getTime() - H) }), now)).toBe(false);
  });
});
