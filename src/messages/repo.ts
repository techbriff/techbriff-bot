import type pg from 'pg';

export type MessageStatus = 'queued' | 'received' | 'sent' | 'delivered' | 'read' | 'failed';

export type NewMessage = {
  tenantId: string;
  contactId: string;
  direction: 'in' | 'out';
  kind: 'text' | 'template';
  body?: string | null;
  type?: string;
  templateName?: string | null;
  wamid?: string | null;
  status: MessageStatus;
  error?: string | null;
  eventId?: string | null;
  createdAt?: Date;
};

export type Message = {
  id: string;
  contactId: string;
  direction: 'in' | 'out';
  kind: 'text' | 'template';
  body: string | null;
  type: string;
  wamid: string | null;
  status: MessageStatus;
  createdAt: Date;
};

export async function insertMessage(pool: pg.Pool, m: NewMessage): Promise<{ id: string; inserted: boolean }> {
  const r = await pool.query(
    `INSERT INTO messages (tenant_id, contact_id, direction, kind, body, type, template_name, wamid, status, error, event_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12, now()))
     ON CONFLICT (wamid) DO NOTHING RETURNING id`,
    [
      m.tenantId,
      m.contactId,
      m.direction,
      m.kind,
      m.body ?? null,
      m.type ?? 'text',
      m.templateName ?? null,
      m.wamid ?? null,
      m.status,
      m.error ?? null,
      m.eventId ?? null,
      m.createdAt ?? null,
    ],
  );
  if (r.rows[0]) return { id: r.rows[0].id, inserted: true };
  const ex = await pool.query('SELECT id FROM messages WHERE wamid = $1', [m.wamid]);
  return { id: ex.rows[0].id, inserted: false };
}

export async function updateStatusByWamid(
  pool: pg.Pool,
  wamid: string,
  status: MessageStatus,
  error?: string | null,
): Promise<boolean> {
  // Só aceita progressão (3.13): um status atrasado não sobrescreve um mais
  // avançado (ex.: 'read' voltando para 'sent'). 'failed' é terminal.
  const rank: Record<MessageStatus, number> = { queued: 0, received: 1, sent: 2, delivered: 3, read: 4, failed: 5 };
  const r = await pool.query(
    `UPDATE messages SET status = $2, error = COALESCE($3, error), updated_at = now() WHERE wamid = $1
     AND $4 > CASE status WHEN 'queued' THEN 0 WHEN 'received' THEN 1 WHEN 'sent' THEN 2
       WHEN 'delivered' THEN 3 WHEN 'read' THEN 4 WHEN 'failed' THEN 5 ELSE -1 END`,
    [wamid, status, error ?? null, rank[status]],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function getMessage(pool: pg.Pool, id: string): Promise<Message | null> {
  const r = await pool.query('SELECT * FROM messages WHERE id = $1', [id]);
  return r.rows[0] ? map(r.rows[0]) : null;
}

export async function recentMessages(pool: pg.Pool, contactId: string, limit = 10): Promise<Message[]> {
  const r = await pool.query(
    `SELECT * FROM (
       SELECT * FROM messages WHERE contact_id = $1
         -- Respostas que o cliente nunca recebeu não entram no histórico (R8).
         AND NOT (direction = 'out' AND status = 'failed')
       -- Ordem determinística: o timestamp da Meta tem precisão de segundos (R7).
       ORDER BY created_at DESC, id DESC LIMIT $2
     ) x ORDER BY created_at ASC, id ASC`,
    [contactId, limit],
  );
  return r.rows.map(map);
}

function map(r: any): Message {
  return {
    id: r.id,
    contactId: r.contact_id,
    direction: r.direction,
    kind: r.kind,
    body: r.body,
    type: r.type,
    wamid: r.wamid,
    status: r.status,
    createdAt: r.created_at,
  };
}
