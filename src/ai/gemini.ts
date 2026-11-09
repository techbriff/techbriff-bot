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

function sdkGenerate(apiKey: string): GenerateFn {
  const ai = new GoogleGenAI({ apiKey });
  return async (req, signal) => {
    const r = await ai.models.generateContent({ ...req, contents: req.contents as any, config: { ...req.config, abortSignal: signal } });
    return {
      content: (r.candidates?.[0]?.content as GenContent) ?? { role: 'model', parts: [] },
      text: r.text ?? '',
      functionCalls: (r.functionCalls ?? []).map((c) => ({ name: c.name ?? '', args: (c.args as Record<string, unknown>) ?? {} })),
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
}): AiClient {
  const generate = opts.generate ?? sdkGenerate(opts.apiKey);
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 10_000;

  async function callOnce(req: GenRequest): Promise<GenResponse> {
    const ctrl = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => { ctrl.abort(); rej(Object.assign(new Error('timeout'), { status: 504 })); }, timeoutMs);
    });
    try {
      return await Promise.race([generate(req, ctrl.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function callWithRetry(req: GenRequest): Promise<GenResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await callOnce(req);
      } catch (e) {
        if (attempt >= MAX_RETRIES || !retryable(e)) throw e;
        await sleep(500 * 2 ** attempt);
      }
    }
  }

  return {
    model: opts.model,
    async chat({ system, history, tools }: { system: string; history: ChatTurn[]; tools: ToolDef[] }): Promise<AiResult> {
      const contents: GenContent[] = history.map((h) => ({ role: h.role, parts: [{ text: h.text }] }));
      const config: Record<string, any> = { systemInstruction: system };
      if (tools.length) {
        config.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }];
      }
      const toolCalls: ToolCallRecord[] = [];
      let tokensIn = 0;
      let tokensOut = 0;

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let res: GenResponse;
        try {
          res = await callWithRetry({ model: opts.model, contents, config });
        } catch (e) {
          return { ok: false, error: `gemini: ${(e as Error).message}`, toolCalls };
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
              result = await tool.run(call.args ?? {});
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
