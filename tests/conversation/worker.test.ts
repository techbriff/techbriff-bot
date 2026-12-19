import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startTestDb } from '../helpers/db.js';
import { makeTenant } from '../helpers/fixtures.js';
import { makeDeps, fakeChannel } from '../helpers/app.js';
import { upsertContact, setHuman, getContact } from '../../src/contacts/repo.js';
import { insertMessage } from '../../src/messages/repo.js';
import { handleInbound, FALLBACK_TEXT, MEDIA_TEXT, OPT_OUT_TEXT, OPT_IN_TEXT } from '../../src/conversation/worker.js';
import type { AiClient, AiResult, ToolDef } from '../../src/ai/types.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});

const NOW = new Date('2026-11-09T15:00:00Z');
let seq = 0;

function fakeAi(behaviour: (input: { system: string; history: any[]; tools: ToolDef[] }) => Promise<AiResult>) {
  const inputs: any[] = [];
  const ai: AiClient = {
    model: 'test-model',
    async chat(i) {
      inputs.push(i);
      return behaviour(i);
    },
  };
  return { ai, inputs };
}
const ok = (text: string): AiResult => ({ ok: true, text, toolCalls: [], tokensIn: 1, tokensOut: 1 });

async function setup(opts: { type?: string; body?: string | null; history?: number } = {}) {
  const t = await makeTenant(db.pool);
  const phone = '+55119' + String(20000000 + ++seq);
  const c = await upsertContact(db.pool, t.id, phone);
  for (let i = 0; i < (opts.history ?? 0); i++) {
    await insertMessage(db.pool, {
      tenantId: t.id,
      contactId: c.id,
      direction: i % 2 ? 'out' : 'in',
      kind: 'text',
      body: 'h' + i,
      status: 'sent',
      createdAt: new Date(NOW.getTime() - (60 - i) * 60_000),
    });
  }
  const m = await insertMessage(db.pool, {
    tenantId: t.id,
    contactId: c.id,
    direction: 'in',
    kind: 'text',
    type: opts.type ?? 'text',
    body: opts.body === undefined ? 'cadê meu pedido?' : opts.body,
    wamid: 'wamid.q' + seq,
    status: 'received',
    createdAt: NOW,
  });
  return { t, c, phone, job: { tenantId: t.id, contactId: c.id, messageId: m.id } };
}

describe('handleInbound', () => {
  it('stays quiet while a human is attending', async () => {
    const s = await setup();
    await setHuman(db.pool, s.c.id, new Date(NOW.getTime() + 3600_000));
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('x'));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(ch.calls).toHaveLength(0);
    expect(a.inputs).toHaveLength(0);
  });

  it('answers media with the fixed text and skips the AI', async () => {
    const s = await setup({ type: 'audio', body: null });
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('x'));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(ch.calls).toEqual([{ kind: 'text', to: s.phone, body: MEDIA_TEXT }]);
    expect(a.inputs).toHaveLength(0);
  });

  it('replies with the AI text and logs it, passing at most 10 messages in order', async () => {
    const s = await setup({ history: 14 });
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('Seu pedido saiu às 14h.'));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(ch.calls).toEqual([{ kind: 'text', to: s.phone, body: 'Seu pedido saiu às 14h.' }]);
    const hist = a.inputs[0].history;
    expect(hist.length).toBeLessThanOrEqual(10);
    expect(hist.at(-1)).toEqual({ role: 'user', text: 'cadê meu pedido?' });
    expect(hist[0].role).toBe('user');
    expect(a.inputs[0].system).toContain('Abrimos das 18h às 23h.');
    expect(a.inputs[0].tools.map((t: ToolDef) => t.name)).toContain('consultarPedidos');
    const out = await db.pool.query(
      "SELECT body, status FROM messages WHERE contact_id=$1 AND direction='out' AND body LIKE 'Seu pedido%'",
      [s.c.id],
    );
    expect(out.rows[0].status).toBe('sent');
    const logs = await db.pool.query('SELECT model, error FROM ai_logs WHERE message_id=$1', [s.job.messageId]);
    expect(logs.rows[0]).toEqual({ model: 'test-model', error: null });
  });

  it('hands off when the AI calls transferirParaHumano', async () => {
    const s = await setup();
    const ch = fakeChannel();
    const a = fakeAi(async (i) => {
      await i.tools.find((t) => t.name === 'transferirParaHumano')!.run({ motivo: 'quer falar com atendente' });
      return ok('Vou te passar para um atendente.');
    });
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(ch.calls[0]).toEqual({ kind: 'text', to: s.phone, body: 'Vou te passar para um atendente.' });
    expect(ch.calls[1].to).toBe('+5511988887777');
    expect(ch.calls[1].body).toContain(s.phone);
    expect(ch.calls[1].body).toContain('quer falar com atendente');
    const c = await getContact(db.pool, s.c.id);
    expect(c?.mode).toBe('human');
    expect(c?.humanUntil?.toISOString()).toBe(new Date(NOW.getTime() + 12 * 3600_000).toISOString());
  });

  it('sends the fallback and hands off when the AI fails', async () => {
    const s = await setup();
    const ch = fakeChannel();
    const a = fakeAi(async () => ({ ok: false, error: 'gemini: 429', toolCalls: [] }));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(ch.calls[0]).toEqual({ kind: 'text', to: s.phone, body: FALLBACK_TEXT });
    expect(FALLBACK_TEXT).toBe('Já vou verificar e te respondo em instantes.');
    expect((await getContact(db.pool, s.c.id))?.mode).toBe('human');
    const logs = await db.pool.query('SELECT error FROM ai_logs WHERE message_id=$1', [s.job.messageId]);
    expect(logs.rows[0].error).toBe('gemini: 429');
  });

  it('sends the fallback and hands off when the tenant limit is reached', async () => {
    const s = await setup();
    await db.pool.query("INSERT INTO ai_usage (tenant_id, day, calls) VALUES ($1, '2026-11-09', 500)", [s.t.id]);
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('x'));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(a.inputs).toHaveLength(0);
    expect(ch.calls[0].body).toBe(FALLBACK_TEXT);
    expect((await getContact(db.pool, s.c.id))?.mode).toBe('human');
  });

  it('warns once per hour on the phone limit, then stays silent', async () => {
    const s = await setup({ history: 0 });
    // Spam estritamente mais antigo que a mensagem do job: com o desempate
    // por (created_at, id) da R7, um spam com o mesmo segundo empataria
    // com ela e o job deferiria para um job que não existe neste teste.
    for (let i = 0; i < 25; i++) {
      await insertMessage(db.pool, {
        tenantId: s.t.id,
        contactId: s.c.id,
        direction: 'in',
        kind: 'text',
        body: 'spam',
        status: 'received',
        createdAt: new Date(NOW.getTime() - (i + 1) * 1000),
      });
    }
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('x'));
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await handleInbound(deps, s.job);
    await handleInbound(deps, s.job);
    expect(a.inputs).toHaveLength(0);
    expect(ch.calls).toHaveLength(1);
  });

  it('replies to the wa_id Meta gave us when it differs from the canonical phone', async () => {
    const s = await setup();
    await db.pool.query("UPDATE contacts SET wa_id='554188887777' WHERE id=$1", [s.c.id]);
    const ch = fakeChannel();
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: fakeAi(async () => ok('oi')).ai, now: () => NOW }), s.job);
    expect(ch.calls[0].to).toBe('+554188887777');
  });

  it('coalesces a burst within the same second (same created_at)', async () => {
    const t = await makeTenant(db.pool);
    const phone = '+55119' + String(20000000 + ++seq);
    const c = await upsertContact(db.pool, t.id, phone);
    const id1 = '10000000-0000-0000-0000-000000000001';
    const id2 = '10000000-0000-0000-0000-000000000002';
    for (const [id, body] of [
      [id1, 'primeira'],
      [id2, 'segunda'],
    ] as const) {
      await db.pool.query(
        `INSERT INTO messages (id, tenant_id, contact_id, direction, kind, body, type, wamid, status, created_at)
         VALUES ($1,$2,$3,'in','text',$4,'text',$5,'received',$6)`,
        [id, t.id, c.id, body, 'wamid.same' + id.slice(-1), NOW],
      );
    }
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('resposta única'));
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await handleInbound(deps, { tenantId: t.id, contactId: c.id, messageId: id1 });
    expect(a.inputs).toHaveLength(0);
    await handleInbound(deps, { tenantId: t.id, contactId: c.id, messageId: id2 });
    expect(a.inputs).toHaveLength(1);
    expect(a.inputs[0].history.at(-1)).toEqual({ role: 'user', text: 'primeira\nsegunda' });
    expect(ch.calls).toHaveLength(1);
  });

  it('excludes failed replies from the AI history', async () => {
    const s = await setup({ history: 2 });
    await insertMessage(db.pool, {
      tenantId: s.t.id,
      contactId: s.c.id,
      direction: 'out',
      kind: 'text',
      body: 'resposta perdida',
      status: 'failed',
      createdAt: new Date(NOW.getTime() - 30 * 60_000),
    });
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('oi'));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    const hist = a.inputs[0].history;
    expect(hist.map((h: any) => h.text).join('\n')).not.toContain('resposta perdida');
  });

  it('leaves a burst to the newest message job, which answers once with the full context', async () => {
    const s = await setup();
    const second = await insertMessage(db.pool, {
      tenantId: s.t.id,
      contactId: s.c.id,
      direction: 'in',
      kind: 'text',
      body: 'é o pedido 7',
      wamid: 'wamid.burst' + seq,
      status: 'received',
      createdAt: new Date(NOW.getTime() + 1000),
    });
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('Seu pedido 7 saiu.'));
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await handleInbound(deps, s.job);
    expect(a.inputs).toHaveLength(0);
    await handleInbound(deps, { ...s.job, messageId: second.id });
    expect(a.inputs).toHaveLength(1);
    expect(a.inputs[0].history.at(-1)).toEqual({ role: 'user', text: 'cadê meu pedido?\né o pedido 7' });
    expect(ch.calls).toHaveLength(1);
  });

  it('never answers the same message twice (job retry)', async () => {
    const s = await setup();
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('oi'));
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await handleInbound(deps, s.job);
    await handleInbound(deps, s.job);
    expect(a.inputs).toHaveLength(1);
    expect(ch.calls).toHaveLength(1);
  });

  it('releases the message for retry when it fails before anything is sent', async () => {
    const s = await setup();
    const ch = fakeChannel();
    let calls = 0;
    const a = fakeAi(async () => {
      if (++calls === 1) throw new Error('db blip');
      return ok('oi');
    });
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await expect(handleInbound(deps, s.job)).rejects.toThrow('db blip');
    await handleInbound(deps, s.job);
    expect(ch.calls).toEqual([{ kind: 'text', to: s.phone, body: 'oi' }]);
  });

  it('keeps the bot on when there is no attendant to alert', async () => {
    const s = await setup();
    await db.pool.query('UPDATE tenants SET handoff_phone=NULL WHERE id=$1', [s.t.id]);
    const a = fakeAi(async () => ({ ok: false, error: 'x', toolCalls: [] }));
    await handleInbound(makeDeps(db.pool, { channel: fakeChannel(), ai: a.ai, now: () => NOW }), s.job);
    expect((await getContact(db.pool, s.c.id))?.mode).toBe('bot');
  });

  it('keeps the bot on and records a visible failure when the attendant alert fails', async () => {
    const s = await setup();
    const calls: string[] = [];
    const ch: any = {
      async sendText(_c: any, to: string) {
        calls.push(to);
        return to === '+5511988887777'
          ? { ok: false, permanent: true, error: 'meta 400 code 131047: fora da janela' }
          : { ok: true, wamid: 'w' + Math.random() };
      },
      async sendTemplate() {
        return { ok: true, wamid: 'x' };
      },
    };
    const a = fakeAi(async () => ({ ok: false, error: 'x', toolCalls: [] }));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(calls).toEqual([s.phone, '+5511988887777']);
    expect((await getContact(db.pool, s.c.id))?.mode).toBe('bot');
    const f = await db.pool.query('SELECT type, status, error FROM events WHERE tenant_id=$1', [s.t.id]);
    expect(f.rows).toEqual([
      { type: 'handoff.alert', status: 'failed', error: 'meta 400 code 131047: fora da janela' },
    ]);
  });

  it('applies the phone limit to media floods too', async () => {
    const s = await setup({ type: 'image', body: null });
    for (let i = 0; i < 25; i++) {
      await insertMessage(db.pool, {
        tenantId: s.t.id,
        contactId: s.c.id,
        direction: 'in',
        kind: 'text',
        type: 'image',
        status: 'received',
        createdAt: new Date(NOW.getTime() - (i + 1) * 1000),
      });
    }
    const ch = fakeChannel();
    await handleInbound(makeDeps(db.pool, { channel: ch, now: () => NOW }), s.job);
    expect(ch.calls.map((c) => c.body)).not.toContain(MEDIA_TEXT);
  });

  it('releases the message for retry when the reply fails temporarily', async () => {
    const s = await setup();
    let n = 0;
    const ch = fakeChannel(() =>
      ++n === 1 ? { ok: false, permanent: false, error: 'meta 500' } : { ok: true, wamid: 'wamid.retry' },
    );
    const a = fakeAi(async () => ok('oi'));
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await expect(handleInbound(deps, s.job)).rejects.toThrow('meta 500');
    await handleInbound(deps, s.job);
    expect(ch.calls).toHaveLength(2);
    const outs = await db.pool.query("SELECT status FROM messages WHERE contact_id=$1 AND direction='out'", [s.c.id]);
    expect(outs.rows.map((r) => r.status).sort()).toEqual(['failed', 'sent']);
  });

  it('does not retry a permanent send failure and keeps the failure visible', async () => {
    const s = await setup();
    const ch = fakeChannel({ ok: false, permanent: true, error: 'meta 400 code 131047: número inválido' });
    const a = fakeAi(async () => ok('oi'));
    const deps = makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW });
    await handleInbound(deps, s.job);
    await handleInbound(deps, s.job);
    expect(ch.calls).toHaveLength(1);
    expect(a.inputs).toHaveLength(1);
    const out = await db.pool.query("SELECT status, error FROM messages WHERE contact_id=$1 AND direction='out'", [
      s.c.id,
    ]);
    expect(out.rows).toEqual([{ status: 'failed', error: 'meta 400 code 131047: número inválido' }]);
    const m = await db.pool.query('SELECT handled_at FROM messages WHERE id=$1', [s.job.messageId]);
    expect(m.rows[0].handled_at).not.toBeNull();
  });

  it('keeps the opt-out when the confirmation reply fails', async () => {
    const s = await setup({ body: 'PARAR' });
    const ch = fakeChannel({ ok: false, permanent: false, error: 'meta 500' });
    await handleInbound(makeDeps(db.pool, { channel: ch, now: () => NOW }), s.job);
    const r = await db.pool.query('SELECT opted_out_at FROM contacts WHERE id=$1', [s.c.id]);
    expect(r.rows[0].opted_out_at).not.toBeNull();
    const out = await db.pool.query("SELECT status FROM messages WHERE contact_id=$1 AND direction='out'", [s.c.id]);
    expect(out.rows[0].status).toBe('failed');
  });

  it('PARAR descadastra dos avisos, confirma e não chama a IA', async () => {
    const s = await setup({ body: 'PARAR' });
    const ch = fakeChannel();
    const a = fakeAi(async () => ok('x'));
    await handleInbound(makeDeps(db.pool, { channel: ch, ai: a.ai, now: () => NOW }), s.job);
    expect(ch.calls).toEqual([{ kind: 'text', to: s.phone, body: OPT_OUT_TEXT }]);
    expect(a.inputs).toHaveLength(0);
    const r = await db.pool.query('SELECT opted_out_at FROM contacts WHERE id=$1', [s.c.id]);
    expect(r.rows[0].opted_out_at).not.toBeNull();
  });

  it('PARAR vale mesmo com mensagem mais nova na fila e com atendente humano', async () => {
    const s = await setup({ body: 'parar' });
    await setHuman(db.pool, s.c.id, new Date(NOW.getTime() + 3600_000));
    await insertMessage(db.pool, {
      tenantId: s.t.id,
      contactId: s.c.id,
      direction: 'in',
      kind: 'text',
      body: 'obrigado',
      status: 'received',
      createdAt: new Date(NOW.getTime() + 1000),
    });
    const ch = fakeChannel();
    await handleInbound(makeDeps(db.pool, { channel: ch, now: () => NOW }), s.job);
    const r = await db.pool.query('SELECT opted_out_at FROM contacts WHERE id=$1', [s.c.id]);
    expect(r.rows[0].opted_out_at).not.toBeNull();
    expect(ch.calls.map((c) => c.body)).toEqual([OPT_OUT_TEXT]);
  });

  it('RECEBER AVISOS volta a inscrever', async () => {
    const s = await setup({ body: 'receber avisos' });
    await db.pool.query('UPDATE contacts SET opted_out_at=$2 WHERE id=$1', [s.c.id, NOW]);
    const ch = fakeChannel();
    await handleInbound(makeDeps(db.pool, { channel: ch, now: () => NOW }), s.job);
    const r = await db.pool.query('SELECT opted_out_at FROM contacts WHERE id=$1', [s.c.id]);
    expect(r.rows[0].opted_out_at).toBeNull();
    expect(ch.calls.map((c) => c.body)).toEqual([OPT_IN_TEXT]);
  });
});
