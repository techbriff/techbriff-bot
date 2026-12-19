import type pg from 'pg';

export async function runRetention(pool: pg.Pool, now: Date, days = 180): Promise<void> {
  const cutoff = new Date(now.getTime() - days * 86400_000);
  await pool.query('DELETE FROM ai_logs WHERE created_at < $1', [cutoff]);
  await pool.query('DELETE FROM messages WHERE created_at < $1', [cutoff]);
  // 'received' e 'sending' nunca são apagados aqui: um evento travado nesses
  // estados é trabalho pendente, não lixo — o sweeper (R2) é quem o recupera.
  // Só estados terminais (sent/skipped/failed) expiram.
  await pool.query("DELETE FROM events WHERE created_at < $1 AND status NOT IN ('received', 'sending')", [cutoff]);
}
