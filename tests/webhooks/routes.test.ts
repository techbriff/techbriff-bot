import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { makeDeps, fakeBoss } from '../helpers/app.js';
import { buildServer } from '../../src/server.js';
import { signSha256 } from '../../src/lib/hmac.js';
import { upsertContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';
import { drainWebhookProcessing } from '../../src/webhooks/routes.js';
import { runSweeper } from '../../src/admin/sweeper.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

const tpl = readFileSync(new URL('../fixtures/meta/batch.json', import.meta.url), 'utf8');
const batchFor = (pnid: string, suffix: string) =>
  tpl.replaceAll('PNID', pnid).replaceAll('wamid.IN', 'wamid.IN' + suffix);

function post(app: any, payload: string, secret = 'meta-secret') {
  return app.inject({
    method: 'POST',
    url: '/webhooks/whatsapp',
    payload,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signSha256(payload, secret) },
  });
}

describe('GET /webhooks/whatsapp', () => {
  it('answers the verification challenge', async () => {
    const app = buildServer(makeDeps(db.pool));
    const ok = await app.inject({
      url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('42');
    const bad = await app.inject({ url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42' });
    expect(bad.statusCode).toBe(403);
  });
});

describe('POST /webhooks/whatsapp', () => {
  it('rejects a bad signature', async () => {
    const app = buildServer(makeDeps(db.pool));
    expect((await post(app, batchFor('X', 'a'), 'wrong')).statusCode).toBe(401);
  });

  it('stores every message, enqueues one job per message grouped by contact, updates statuses', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5511999999999');
    await insertMessage(db.pool, {
      tenantId: t.id,
      contactId: c.id,
      direction: 'out',
      kind: 'text',
      body: 'x',
      wamid: 'wamid.OUT1',
      status: 'sent',
    });
    const boss = fakeBoss();
    const app = buildServer(makeDeps(db.pool, { boss: boss as any }));
    const r = await post(app, batchFor(t.waPhoneNumberId, 'b'));
    expect(r.statusCode).toBe(200);
    await drainWebhookProcessing();
    const ins = await db.pool.query(
      "SELECT id, body, type, status FROM messages WHERE contact_id=$1 AND direction='in' ORDER BY wamid",
      [c.id],
    );
    expect(ins.rows.map((x) => [x.body, x.type, x.status])).toEqual([
      ['cadê meu pedido?', 'text', 'received'],
      [null, 'audio', 'received'],
    ]);
    expect(boss.sent).toHaveLength(2);
    expect(boss.sent[0]).toMatchObject({
      name: 'inbound',
      data: { tenantId: t.id, contactId: c.id },
      options: { group: { id: c.id } },
    });
    const out = await db.pool.query("SELECT status FROM messages WHERE wamid='wamid.OUT1'");
    expect(out.rows[0].status).toBe('delivered');
    const contact = await db.pool.query('SELECT last_inbound_at, opted_in_at, name FROM contacts WHERE id=$1', [c.id]);
    expect(contact.rows[0].last_inbound_at).not.toBeNull();
    expect(contact.rows[0].opted_in_at).not.toBeNull();
    expect(contact.rows[0].name).toBe('Ana');
  });

  it('ignores redelivered messages, unknown statuses and unknown numbers', async () => {
    const t = await makeTenant(db.pool);
    const boss = fakeBoss();
    const app = buildServer(makeDeps(db.pool, { boss: boss as any }));
    const payload = batchFor(t.waPhoneNumberId, 'c');
    expect((await post(app, payload)).statusCode).toBe(200);
    expect((await post(app, payload)).statusCode).toBe(200);
    await drainWebhookProcessing();
    expect(boss.sent).toHaveLength(2);
    expect((await post(app, batchFor('sem-tenant', 'd'))).statusCode).toBe(200);
    await drainWebhookProcessing();
    expect(boss.sent).toHaveLength(2);
  });

  it('answers 200 and keeps the message when the queue is down, so the sweeper recovers it', async () => {
    const t = await makeTenant(db.pool);
    const brokenBoss = {
      send: async () => {
        throw new Error('down');
      },
    };
    const app = buildServer(makeDeps(db.pool, { boss: brokenBoss as any }));
    expect((await post(app, batchFor(t.waPhoneNumberId, 'e'))).statusCode).toBe(200);
    await drainWebhookProcessing();
    const rows = await db.pool.query("SELECT id, handled_at FROM messages WHERE wamid LIKE 'wamid.INe%'");
    expect(rows.rowCount).toBe(2);
    expect(rows.rows.every((r) => r.handled_at === null)).toBe(true);
    // Com a fila de volta, o sweeper (R2) reenfileira as mensagens órfãs.
    // (Outras mensagens antigas do arquivo também podem ser reenfileiradas;
    // por isso a afirmação é só sobre as duas deste teste.)
    await db.pool.query("UPDATE messages SET created_at = now() - interval '10 minutes' WHERE wamid LIKE 'wamid.INe%'");
    const boss = fakeBoss();
    const r = await runSweeper(db.pool, boss as any, new Date());
    expect(r.orphanInboundRequeued).toBeGreaterThanOrEqual(2);
    const ids = new Set(rows.rows.map((x) => x.id));
    const mine = boss.sent.filter((j: any) => j.name === 'inbound' && ids.has(j.data.messageId));
    expect(mine).toHaveLength(2);
  });

  it('matches a wa_id without the 9th digit to the canonical contact and stores the wa_id', async () => {
    const t = await makeTenant(db.pool);
    const c = await upsertContact(db.pool, t.id, '+5541988887777');
    const boss = fakeBoss();
    const app = buildServer(makeDeps(db.pool, { boss: boss as any }));
    const payload = batchFor(t.waPhoneNumberId, 'f').replaceAll('5511999999999', '554188887777');
    expect((await post(app, payload)).statusCode).toBe(200);
    await drainWebhookProcessing();
    expect(boss.sent[0].data.contactId).toBe(c.id);
    const row = await db.pool.query('SELECT wa_id FROM contacts WHERE id=$1', [c.id]);
    expect(row.rows[0].wa_id).toBe('554188887777');
  });
});
