import { describe, it, expect } from 'vitest';
import { buildTools } from '../../src/tools/index.js';
import { appGet } from '../../src/tools/appClient.js';
import { tenantInput } from '../helpers/fixtures.js';
import type { Contact } from '../../src/contacts/repo.js';

const contact: Contact = {
  id: 'c1',
  tenantId: 't1',
  phone: '+5511999999999',
  name: null,
  optedInAt: null,
  lastInboundAt: null,
  mode: 'bot',
  humanUntil: null,
};
const tenant = (appType: 'nham' | 'habitae' | 'vision') => ({
  id: 't1',
  ...tenantInput({ appType, appApiUrl: 'https://app.test/api/' }),
});

function recFetch(status = 200, body: unknown = { ok: 1 }) {
  const urls: string[] = [];
  const headers: any[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    urls.push(url);
    headers.push(init.headers);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fn, urls, headers };
}

describe('buildTools', () => {
  it('exposes the right tools per app type', () => {
    const names = (t: any) => buildTools(t, contact, () => {}).map((x) => x.name);
    expect(names(tenant('nham'))).toEqual(['consultarPedidos', 'consultarInfoRestaurante', 'transferirParaHumano']);
    expect(names(tenant('habitae'))).toEqual(['consultarEntregas', 'transferirParaHumano']);
    expect(names(tenant('vision'))).toEqual(['consultarAlertas', 'transferirParaHumano']);
  });

  it('never accepts a phone argument and always queries the sender phone', async () => {
    const f = recFetch(200, { pedidos: [] });
    const tools = buildTools(tenant('nham'), contact, () => {}, f.fn);
    for (const t of tools) expect(JSON.stringify(t.parameters)).not.toMatch(/phone|telefone/i);
    await tools[0].run({ phone: '+5500000000000' });
    expect(f.urls[0]).toBe('https://app.test/api/bot/orders?phone=%2B5511999999999');
    expect(f.headers[0].Authorization).toBe('Bearer app-key');
  });

  it('transferirParaHumano calls onHandoff with the reason', async () => {
    const reasons: string[] = [];
    const t = buildTools(tenant('vision'), contact, (m) => reasons.push(m)).find(
      (x) => x.name === 'transferirParaHumano',
    )!;
    await t.run({ motivo: 'cliente pediu atendente' });
    expect(reasons).toEqual(['cliente pediu atendente']);
  });
});

describe('appGet', () => {
  it('throws on non-2xx', async () => {
    await expect(appGet(tenant('nham'), '/bot/info', {}, recFetch(500).fn)).rejects.toThrow();
  });
});
