import pg from 'pg';

export function createPool(url: string): pg.Pool {
  // O pooler do Supabase (modo session) aceita só 15 conexões no total, e no
  // deploy a instância antiga e a nova ficam no ar juntas. App + fila usam no
  // máximo 6 por instância, então duas instâncias cabem (12).
  return new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10_000 });
}
