import type pg from 'pg';
import type { TemplateRow } from './render.js';

export async function getTemplate(pool: pg.Pool, tenantId: string, eventType: string): Promise<TemplateRow | null> {
  const r = await pool.query('SELECT * FROM templates WHERE tenant_id=$1 AND event_type=$2', [tenantId, eventType]);
  const x = r.rows[0];
  return x
    ? {
        eventType: x.event_type,
        waTemplateName: x.wa_template_name,
        language: x.language,
        variables: x.variables,
        fallbackText: x.fallback_text,
      }
    : null;
}

export async function upsertTemplate(pool: pg.Pool, tenantId: string, t: TemplateRow): Promise<void> {
  await pool.query(
    `INSERT INTO templates (tenant_id, event_type, wa_template_name, language, variables, fallback_text)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tenant_id, event_type) DO UPDATE SET wa_template_name=EXCLUDED.wa_template_name,
       language=EXCLUDED.language, variables=EXCLUDED.variables, fallback_text=EXCLUDED.fallback_text`,
    [tenantId, t.eventType, t.waTemplateName, t.language, JSON.stringify(t.variables), t.fallbackText],
  );
}
