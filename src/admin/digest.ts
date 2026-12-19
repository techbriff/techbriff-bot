import type pg from 'pg';
import type { Config } from '../config.js';

// Resumo diário de falhas (R6): o /admin/failures já existe, mas ninguém
// é avisado para olhar. O digest é enviado para o webhook configurado em
// ALERT_WEBHOOK_URL (Slack, Discord...) e pode ser disparado manualmente
// em POST /admin/digest/run.

export type FailuresDigest = {
  since: Date;
  until: Date;
  eventsFailed: number;
  messagesFailed: number;
  handoffAlertsFailed: number;
  aiErrors: number;
  /** Tenants sem telefone de handoff (R4) e quantos erros de IA tiveram. */
  tenantsWithoutHandoff: { id: string; name: string; aiErrors24h: number }[];
  topErrors: { error: string; count: number }[];
};

export async function buildFailuresDigest(pool: pg.Pool, now: Date, hours = 24): Promise<FailuresDigest> {
  const since = new Date(now.getTime() - hours * 3600_000);
  const counts = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM events WHERE status = 'failed' AND created_at >= $1) AS events_failed,
       (SELECT count(*)::int FROM messages WHERE status = 'failed' AND created_at >= $1) AS messages_failed,
       (SELECT count(*)::int FROM events WHERE type = 'handoff.alert' AND status = 'failed' AND created_at >= $1) AS handoff_failed,
       (SELECT count(*)::int FROM ai_logs WHERE error IS NOT NULL AND created_at >= $1) AS ai_errors`,
    [since],
  );
  const tenants = await pool.query(
    `SELECT t.id, t.name,
       (SELECT count(*)::int FROM ai_logs a JOIN messages m ON m.id = a.message_id
        WHERE m.tenant_id = t.id AND a.error IS NOT NULL AND a.created_at >= $1) AS ai_errors
     FROM tenants t WHERE t.handoff_phone IS NULL ORDER BY ai_errors DESC`,
    [since],
  );
  const top = await pool.query(
    `SELECT error, count(*)::int AS n FROM (
       SELECT error FROM events WHERE status = 'failed' AND created_at >= $1 AND error IS NOT NULL
       UNION ALL
       SELECT error FROM messages WHERE status = 'failed' AND created_at >= $1 AND error IS NOT NULL
     ) x GROUP BY error ORDER BY n DESC LIMIT 5`,
    [since],
  );
  return {
    since,
    until: now,
    eventsFailed: counts.rows[0].events_failed,
    messagesFailed: counts.rows[0].messages_failed,
    handoffAlertsFailed: counts.rows[0].handoff_failed,
    aiErrors: counts.rows[0].ai_errors,
    tenantsWithoutHandoff: tenants.rows.map((r) => ({ id: r.id, name: r.name, aiErrors24h: r.ai_errors })),
    topErrors: top.rows.map((r) => ({ error: r.error, count: r.n })),
  };
}

export function formatDigest(d: FailuresDigest): string {
  const lines = [
    `Resumo de falhas do bot (últimas 24h):`,
    `- eventos com falha: ${d.eventsFailed}`,
    `- mensagens com falha: ${d.messagesFailed}`,
    `- alertas de handoff com falha: ${d.handoffAlertsFailed}`,
    `- erros da IA: ${d.aiErrors}`,
  ];
  const risky = d.tenantsWithoutHandoff.filter((t) => t.aiErrors24h > 0);
  if (risky.length) {
    lines.push(`Tenants sem telefone de handoff e com erros de IA (ninguém é avisado):`);
    for (const t of risky) lines.push(`- ${t.name}: ${t.aiErrors24h} erro(s) de IA`);
  }
  if (d.topErrors.length) {
    lines.push(`Principais erros:`);
    for (const e of d.topErrors) lines.push(`- (${e.count}x) ${e.error}`);
  }
  return lines.join('\n');
}

export type DigestSendResult = { sent: boolean; reason: string; digest: FailuresDigest };

export async function sendFailuresDigest(
  pool: pg.Pool,
  config: Pick<Config, 'alertWebhookUrl'>,
  now: Date,
  fetchFn: typeof fetch = fetch,
): Promise<DigestSendResult> {
  const digest = await buildFailuresDigest(pool, now);
  const hasFailures = digest.eventsFailed + digest.messagesFailed + digest.handoffAlertsFailed + digest.aiErrors > 0;
  const riskyTenants = digest.tenantsWithoutHandoff.filter((t) => t.aiErrors24h > 0);
  if (!config.alertWebhookUrl) return { sent: false, reason: 'ALERT_WEBHOOK_URL não configurado', digest };
  // Sem falhas e sem tenant em risco: não envia (evita spam diário de "tudo ok").
  if (!hasFailures && riskyTenants.length === 0) return { sent: false, reason: 'sem falhas no período', digest };
  try {
    const res = await fetchFn(config.alertWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: formatDigest(digest), ...digest }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { sent: false, reason: `webhook respondeu ${res.status}`, digest };
    return { sent: true, reason: 'ok', digest };
  } catch (e) {
    console.error('[digest] falha ao enviar resumo', e);
    return { sent: false, reason: `erro: ${(e as Error).message}`, digest };
  }
}
