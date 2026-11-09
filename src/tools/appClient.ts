import type { Tenant } from '../tenants/repo.js';

export async function appGet(
  tenant: Tenant,
  path: string,
  query: Record<string, string>,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  const base = tenant.appApiUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams(query).toString();
  const url = `${base}${path}${qs ? '?' + qs : ''}`;
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${tenant.appApiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`app ${res.status} em ${path}`);
  return res.json();
}
