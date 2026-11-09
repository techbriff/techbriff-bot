export type ToolDef = {
  name: string;
  description: string;
  parameters: object;
  run(args: Record<string, unknown>): Promise<unknown>;
};

export type ChatTurn = { role: 'user' | 'model'; text: string };

export type ToolCallRecord = { name: string; args: unknown; result: unknown };

export type AiResult =
  | { ok: true; text: string; toolCalls: ToolCallRecord[]; tokensIn: number; tokensOut: number }
  | { ok: false; error: string; toolCalls: ToolCallRecord[] };

export interface AiClient {
  readonly model: string;
  chat(input: { system: string; history: ChatTurn[]; tools: ToolDef[] }): Promise<AiResult>;
}
