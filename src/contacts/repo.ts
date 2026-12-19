import type pg from 'pg';

export type Contact = {
  id: string;
  tenantId: string;
  phone: string | null;
  bsuid?: string | null;
  name: string | null;
  optedInAt: Date | null;
  lastInboundAt: Date | null;
  mode: 'bot' | 'human';
  humanUntil: Date | null;
  waId?: string | null;
  optedOutAt?: Date | null;
};

const WINDOW_MS = 24 * 3600_000;

export function mapContact(r: any): Contact {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    phone: r.phone,
    bsuid: r.bsuid ?? null,
    name: r.name,
    optedInAt: r.opted_in_at,
    lastInboundAt: r.last_inbound_at,
    mode: r.mode,
    humanUntil: r.human_until,
    waId: r.wa_id ?? null,
    optedOutAt: r.opted_out_at ?? null,
  };
}

export async function upsertContact(
  pool: pg.Pool,
  tenantId: string,
  phone: string,
  name?: string | null,
  waId?: string | null,
  bsuid?: string | null,
): Promise<Contact> {
  const r = await pool.query(
    `INSERT INTO contacts (tenant_id, phone, name, wa_id, bsuid) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, phone) DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name),
       wa_id = COALESCE(EXCLUDED.wa_id, contacts.wa_id),
       bsuid = COALESCE(EXCLUDED.bsuid, contacts.bsuid)
     RETURNING *`,
    [tenantId, phone, name ?? null, waId ?? null, bsuid ?? null],
  );
  return mapContact(r.rows[0]);
}

/** Cliente só com BSUID (username, sem telefone): identidade é o BSUID. */
export async function upsertBsuidContact(
  pool: pg.Pool,
  tenantId: string,
  bsuid: string,
  name?: string | null,
): Promise<Contact> {
  const r = await pool.query(
    `INSERT INTO contacts (tenant_id, phone, name, bsuid) VALUES ($1,NULL,$2,$3)
     ON CONFLICT (tenant_id, bsuid) WHERE bsuid IS NOT NULL
     DO UPDATE SET name = COALESCE(EXCLUDED.name, contacts.name)
     RETURNING *`,
    [tenantId, name ?? null, bsuid],
  );
  return mapContact(r.rows[0]);
}

export async function getContact(pool: pg.Pool, id: string): Promise<Contact | null> {
  const r = await pool.query('SELECT * FROM contacts WHERE id = $1', [id]);
  return r.rows[0] ? mapContact(r.rows[0]) : null;
}

export async function markInbound(pool: pg.Pool, contactId: string, at: Date): Promise<void> {
  await pool.query(
    `UPDATE contacts SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, $2), $2),
       opted_in_at = COALESCE(opted_in_at, $2) WHERE id = $1`,
    [contactId, at],
  );
}

export async function setHuman(pool: pg.Pool, contactId: string, until: Date): Promise<void> {
  await pool.query(`UPDATE contacts SET mode = 'human', human_until = $2 WHERE id = $1`, [contactId, until]);
}

export function isWindowOpen(c: Contact, now: Date): boolean {
  return !!c.lastInboundAt && now.getTime() - c.lastInboundAt.getTime() < WINDOW_MS;
}

export function isHuman(c: Contact, now: Date): boolean {
  return c.mode === 'human' && !!c.humanUntil && c.humanUntil.getTime() > now.getTime();
}

/** Para onde enviar: wa_id da Meta, senão telefone canônico, senão o BSUID. */
export function recipient(c: Contact): string {
  if (c.waId) return '+' + c.waId;
  if (c.phone) return c.phone;
  return c.bsuid ?? '';
}
