import { z } from 'zod';

export type Config = {
  port: number;
  databaseUrl: string;
  encryptionKey: Buffer;
  metaAppSecret: string;
  metaVerifyToken: string;
  waGraphVersion: string;
  geminiApiKey: string;
  geminiModel: string;
  adminToken: string;
  /** Webhook (ex.: Slack/Discord) que recebe o resumo diário de falhas. Vazio = desligado. */
  alertWebhookUrl?: string;
};

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  ENCRYPTION_KEY: z.string().min(1),
  META_APP_SECRET: z.string().min(1),
  META_VERIFY_TOKEN: z.string().min(1),
  WA_GRAPH_VERSION: z.string().min(1).default('v25.0'),
  GEMINI_API_KEY: z.string().min(1),
  GEMINI_MODEL: z.string().min(1),
  ADMIN_TOKEN: z.string().min(1),
  ALERT_WEBHOOK_URL: z.string().url().optional(),
});

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const vars = r.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Configuração inválida: ${vars}`);
  }
  const e = r.data;
  const key = Buffer.from(e.ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) throw new Error('Configuração inválida: ENCRYPTION_KEY deve ter 32 bytes em base64');
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    encryptionKey: key,
    metaAppSecret: e.META_APP_SECRET,
    metaVerifyToken: e.META_VERIFY_TOKEN,
    waGraphVersion: e.WA_GRAPH_VERSION,
    geminiApiKey: e.GEMINI_API_KEY,
    geminiModel: e.GEMINI_MODEL,
    adminToken: e.ADMIN_TOKEN,
    alertWebhookUrl: e.ALERT_WEBHOOK_URL,
  };
}
