import type { Deps } from '../server.js';
import { getTenant } from '../tenants/repo.js';
import { upsertContact, isWindowOpen, recipient } from '../contacts/repo.js';
import { insertMessage } from '../messages/repo.js';
import { getTemplate } from './templates.js';
import { renderFallback, renderTemplateParams, MissingVariableError } from './render.js';

export class TemporaryError extends Error {}

async function finish(deps: Deps, id: string, status: 'sent' | 'skipped' | 'failed', error: string | null = null) {
  await deps.pool.query('UPDATE events SET status=$2, error=$3 WHERE id=$1', [id, status, error]);
}

export async function handleNotify(deps: Deps, job: { eventRowId: string }, opts: { lastAttempt?: boolean } = {}): Promise<void> {
  const r = await deps.pool.query('SELECT * FROM events WHERE id=$1', [job.eventRowId]);
  const ev = r.rows[0];
  if (!ev || ev.status !== 'received') return;

  const tenant = await getTenant(deps.pool, deps.config.encryptionKey, ev.tenant_id);
  if (!tenant || !tenant.active) return finish(deps, ev.id, 'skipped', 'tenant_inativo');

  const payload = ev.payload as { phone: string; optIn?: boolean };
  let contact = await upsertContact(deps.pool, tenant.id, payload.phone);
  if (!contact.optedInAt && payload.optIn === true) {
    await deps.pool.query('UPDATE contacts SET opted_in_at = COALESCE(opted_in_at, $2) WHERE id=$1', [contact.id, deps.now()]);
    contact = { ...contact, optedInAt: deps.now() };
  }
  if (!contact.optedInAt) return finish(deps, ev.id, 'skipped', 'sem_opt_in');

  const tpl = await getTemplate(deps.pool, tenant.id, ev.type);
  if (!tpl) return finish(deps, ev.id, 'failed', 'template_not_configured');

  const creds = { phoneNumberId: tenant.waPhoneNumberId, accessToken: tenant.waAccessToken };
  const windowOpen = isWindowOpen(contact, deps.now());
  let body: string | null = null;
  let params: string[] = [];
  try {
    if (windowOpen) body = renderFallback(tpl, payload);
    else params = renderTemplateParams(tpl, payload);
  } catch (e) {
    if (e instanceof MissingVariableError) return finish(deps, ev.id, 'failed', e.message);
    throw e;
  }

  const res = windowOpen
    ? await deps.channel.sendText(creds, recipient(contact), body!)
    : await deps.channel.sendTemplate(creds, recipient(contact), tpl.waTemplateName, tpl.language, params);

  if (!res.ok) {
    if (res.permanent || opts.lastAttempt) return finish(deps, ev.id, 'failed', res.error);
    throw new TemporaryError(res.error);
  }

  await insertMessage(deps.pool, {
    tenantId: tenant.id, contactId: contact.id, direction: 'out', kind: windowOpen ? 'text' : 'template',
    body: windowOpen ? body : params.join(' | '), templateName: windowOpen ? null : tpl.waTemplateName,
    wamid: res.wamid, status: 'sent', eventId: ev.id,
  });
  await finish(deps, ev.id, 'sent');
}
