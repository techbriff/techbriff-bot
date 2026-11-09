import { describe, it, expect } from 'vitest';
import { createGeminiClient, type GenerateFn, type GenResponse } from '../../src/ai/gemini.js';
import type { ToolDef } from '../../src/ai/types.js';

const textResp = (text: string): GenResponse => ({
  content: { role: 'model', parts: [{ text }] }, text, functionCalls: [], usage: { in: 10, out: 5 },
});
const callResp = (name: string, args: object): GenResponse => ({
  content: { role: 'model', parts: [{ functionCall: { name, args }, thoughtSignature: 'sig' }] },
  text: '', functionCalls: [{ name, args }], usage: { in: 3, out: 1 },
});
const http = (status: number) => Object.assign(new Error('http ' + status), { status });

function scripted(steps: (GenResponse | Error | 'hang')[]) {
  const calls: any[] = [];
  const fn: GenerateFn = async (req, signal) => {
    calls.push(structuredClone(req));
    const s = steps.shift();
    if (s === 'hang') return new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
    if (s instanceof Error) throw s;
    return s!;
  };
  return { fn, calls };
}

const tool = (run: ToolDef['run']): ToolDef => ({ name: 'consultarPedidos', description: 'd', parameters: { type: 'object', properties: {} }, run });
const input = (tools: ToolDef[]) => ({ system: 'sys', history: [{ role: 'user' as const, text: 'cadê meu pedido?' }], tools });
const sleeps: number[] = [];
const sleep = async (ms: number) => { sleeps.push(ms); };

describe('gemini client', () => {
  it('runs a tool and returns the final text', async () => {
    const g = scripted([callResp('consultarPedidos', {}), textResp('Seu pedido saiu.')]);
    const ai = createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep });
    const r = await ai.chat(input([tool(async () => ({ pedidos: [{ status: 'saiu' }] }))]));
    expect(r).toMatchObject({ ok: true, text: 'Seu pedido saiu.', tokensIn: 13, tokensOut: 6 });
    expect(r.toolCalls).toEqual([{ name: 'consultarPedidos', args: {}, result: { pedidos: [{ status: 'saiu' }] } }]);
    const second = g.calls[1];
    expect(second.contents.at(-2)).toEqual(callResp('consultarPedidos', {}).content);
    expect(second.contents.at(-1)).toEqual({
      role: 'user', parts: [{ functionResponse: { name: 'consultarPedidos', response: { result: { pedidos: [{ status: 'saiu' }] } } } }],
    });
    expect(g.calls[0].config.systemInstruction).toBe('sys');
    expect(g.calls[0].config.tools[0].functionDeclarations[0].name).toBe('consultarPedidos');
  });

  it('stops after 3 tool rounds', async () => {
    const g = scripted([1, 2, 3, 4].map(() => callResp('consultarPedidos', {})));
    const ai = createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep });
    const r = await ai.chat(input([tool(async () => 1)]));
    expect(r).toMatchObject({ ok: false, error: 'max_tool_rounds' });
    expect(g.calls).toHaveLength(3);
  });

  it('retries 429 twice with growing backoff', async () => {
    sleeps.length = 0;
    const g = scripted([http(429), http(429), textResp('oi')]);
    const r = await createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep }).chat(input([]));
    expect(r).toMatchObject({ ok: true, text: 'oi' });
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
  });

  it('gives up after three 429s', async () => {
    const g = scripted([http(429), http(503), http(429)]);
    const r = await createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep }).chat(input([]));
    expect(r.ok).toBe(false);
    expect(g.calls).toHaveLength(3);
  });

  it('does not retry a 400', async () => {
    const g = scripted([http(400), textResp('x')]);
    const r = await createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep }).chat(input([]));
    expect(r.ok).toBe(false);
    expect(g.calls).toHaveLength(1);
  });

  it('treats a slow call as a retryable failure', async () => {
    const g = scripted(['hang', textResp('ok')]);
    const r = await createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep, timeoutMs: 30 }).chat(input([]));
    expect(r).toMatchObject({ ok: true, text: 'ok' });
  });

  it('turns a throwing tool into {erro: indisponivel}', async () => {
    const g = scripted([callResp('consultarPedidos', {}), textResp('Não consegui consultar agora.')]);
    const ai = createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep });
    const r = await ai.chat(input([tool(async () => { throw new Error('boom'); })]));
    expect(r.ok).toBe(true);
    expect(r.toolCalls[0].result).toEqual({ erro: 'indisponivel' });
  });

  it('answers unknown tools with an error instead of crashing', async () => {
    const g = scripted([callResp('inventada', {}), textResp('ok')]);
    const r = await createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep }).chat(input([]));
    expect(r.ok).toBe(true);
    expect(r.toolCalls[0].result).toEqual({ erro: 'ferramenta_desconhecida' });
  });

  it('fails on an empty final answer', async () => {
    const g = scripted([textResp('   ')]);
    const r = await createGeminiClient({ apiKey: 'k', model: 'm', generate: g.fn, sleep }).chat(input([]));
    expect(r).toMatchObject({ ok: false, error: 'resposta_vazia' });
  });
});
