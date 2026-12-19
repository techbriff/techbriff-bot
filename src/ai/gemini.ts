import { GoogleGenAI } from '@google/genai';
import type { AiClient, AiResult, ChatTurn, ToolCallRecord, ToolDef } from './types.js';

export type GenContent = { role: string; parts: Record<string, unknown>[] };
export type GenRequest = { model: string; contents: GenContent[]; config: Record<string, any> };
export type GenResponse = {
  content: GenContent;
  text: string;
  functionCalls: { name: string; args: Record<string, unknown> }[];
  usage: { in: number; out: number };
};
export type GenerateFn = (req: GenRequest, signal: AbortSignal) => Promise<GenResponse>;

const MAX_TOOL_ROUNDS = 3;
const MAX_RETRIES = 2;
// Teto de resultado de ferramenta (R10): listas grandes viram contexto (e
// custo de tokens) à toa — os últimos itens são os relevantes — e ficam
// gravadas integrais em ai_logs.tool_calls.
const MAX_TOOL_ITEMS = 20;
const MAX_TOOL_RESULT_CHARS = 8000;
// Deadline global por resposta (R9): sem ele, 3 rodadas × 3 tentativas × 10 s
// travam a fila do contato por mais de 90 s.
const DEFAULT_DEADLINE_MS = 60_000;
// Nenhuma espera de retry passa disso; o deadline corta o resto.
const MAX_RETRY_WAIT_MS = 60_000;

/** Lê o Retry-After do erro (segundos ou data HTTP), nas formas que o SDK expõe. */
function retryAfterMs(e: unknown): number | null {
  const headers: any = (e as any)?.response?.headers ?? (e as any)?.headers;
  if (!headers) return null;
  const raw =
    typeof headers.get === 'function'
      ? (headers.get('retry-after') ?? headers.get('Retry-After'))
      : (headers['retry-after'] ?? headers['Retry-After']);
  if (raw == null || raw === '') return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const date = Date.parse(String(raw));
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

/** Corta o resultado de ferramenta antes de devolver ao Gemini (R10). */
function limitToolResult(result: unknown): unknown {
  let value = result;
  if (Array.isArray(value) && value.length > MAX_TOOL_ITEMS) {
    value = value.slice(-MAX_TOOL_ITEMS);
  }
  const json = JSON.stringify(value);
  if (json && json.length > MAX_TOOL_RESULT_CHARS) {
    return json.slice(0, MAX_TOOL_RESULT_CHARS) + '… [truncado]';
  }
  return value;
}

function sdkGenerate(apiKey: string): GenerateFn {
  const ai = new GoogleGenAI({ apiKey });
  return async (req, signal) => {
    const r = await ai.models.generateContent({
      ...req,
      contents: req.contents as any,
      config: { ...req.config, abortSignal: signal },
    });
    return {
      content: (r.candidates?.[0]?.content as GenContent) ?? { role: 'model', parts: [] },
      text: r.text ?? '',
      functionCalls: (r.functionCalls ?? []).map((c) => ({
        name: c.name ?? '',
        args: (c.args as Record<string, unknown>) ?? {},
      })),
      usage: { in: r.usageMetadata?.promptTokenCount ?? 0, out: r.usageMetadata?.candidatesTokenCount ?? 0 },
    };
  };
}

function retryable(e: unknown): boolean {
  const status = Number((e as any)?.status ?? (e as any)?.code);
  if (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
  return true;
}

export function createGeminiClient(opts: {
  apiKey: string;
  model: string;
  generate?: GenerateFn;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  deadlineMs?: number;
}): AiClient {
  const generate = opts.generate ?? sdkGenerate(opts.apiKey);
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;

  async function callOnce(req: GenRequest, deadline: number): Promise<GenResponse> {
    // O timeout de uma chamada nunca passa do deadline global (R9).
    const cap = Math.min(timeoutMs, Math.max(0, deadline - Date.now()));
    const ctrl = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => {
        ctrl.abort();
        rej(Object.assign(new Error('timeout'), { status: 504 }));
      }, cap);
    });
    try {
      return await Promise.race([generate(req, ctrl.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function callWithRetry(req: GenRequest, deadline: number): Promise<GenResponse> {
    for (let attempt = 0; ; attempt++) {
      if (Date.now() >= deadline) throw new Error('deadline_excedido');
      try {
        return await callOnce(req, deadline);
      } catch (e) {
        if ((e as Error).message === 'deadline_excedido' || attempt >= MAX_RETRIES || !retryable(e)) throw e;
        // Respeita o Retry-After do 429 (R10); sem ele, backoff exponencial.
        const wait = Math.min(
          retryAfterMs(e) ?? 500 * 2 ** attempt,
          MAX_RETRY_WAIT_MS,
          Math.max(0, deadline - Date.now()),
        );
        if (wait > 0) await sleep(wait);
      }
    }
  }

  return {
    model: opts.model,
    async chat({
      system,
      history,
      tools,
    }: {
      system: string;
      history: ChatTurn[];
      tools: ToolDef[];
    }): Promise<AiResult> {
      const deadline = Date.now() + deadlineMs;
      const contents: GenContent[] = history.map((h) => ({ role: h.role, parts: [{ text: h.text }] }));
      const config: Record<string, any> = { systemInstruction: system };
      if (tools.length) {
        config.tools = [
          {
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description,
              parametersJsonSchema: t.parameters,
            })),
          },
        ];
      }
      const toolCalls: ToolCallRecord[] = [];
      let tokensIn = 0;
      let tokensOut = 0;

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let res: GenResponse;
        try {
          res = await callWithRetry({ model: opts.model, contents, config }, deadline);
        } catch (e) {
          const msg = (e as Error).message;
          return { ok: false, error: msg === 'deadline_excedido' ? 'deadline_excedido' : `gemini: ${msg}`, toolCalls };
        }
        tokensIn += res.usage.in;
        tokensOut += res.usage.out;

        if (!res.functionCalls.length) {
          const text = res.text.trim();
          if (!text) return { ok: false, error: 'resposta_vazia', toolCalls };
          return { ok: true, text, toolCalls, tokensIn, tokensOut };
        }

        contents.push(res.content);
        const parts: Record<string, unknown>[] = [];
        for (const call of res.functionCalls) {
          const tool = tools.find((t) => t.name === call.name);
          let result: unknown;
          if (!tool) result = { erro: 'ferramenta_desconhecida' };
          else {
            try {
              result = limitToolResult(await tool.run(call.args ?? {}));
            } catch {
              result = { erro: 'indisponivel' };
            }
          }
          toolCalls.push({ name: call.name, args: call.args, result });
          parts.push({ functionResponse: { name: call.name, response: { result } } });
        }
        contents.push({ role: 'user', parts });
      }
      return { ok: false, error: 'max_tool_rounds', toolCalls };
    },
  };
}
