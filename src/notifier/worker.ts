import type { Deps } from '../server.js';
import { getTenant } from '../tenants/repo.js';
import { upsertContact, isWindowOpen, recipient } from '../contacts/repo.js';
import { insertMessage } from '../messages/repo.js';
import { getTemplate } from './templates.js';
import { renderFallback, renderTemplateParams, MissingVariableError } from './render.js';

export class TemporaryError extends Error {}

async function finish(deps: Deps, id: string, status: 'sent' | 'skipped' | 'failed', error: string | null = null) {
  await deps.pool.query('UPDATE events SET status=$2, error=$3, sending_since = NULL WHERE id=$1', [id, status, error]);
}

export async function handleNotify(
  deps: Deps,
  job: { eventRowId: string },
  opts: { lastAttempt?: boolean } = {},
): Promise<void> {
  // Reserva o evento: só um worker envia, e um retry nunca reenvia o que a Meta já aceitou.
  // sending_since marca o início do lease (R2): se o processo morrer aqui, o sweeper recupera.
  const r = await deps.pool.query(
    "UPDATE events SET status = 'sending', sending_since = now() WHERE id = $1 AND status = 'received' RETURNING *",
    [job.eventRowId],
  );
  const ev = r.rows[0];
  if (!ev) return;
  let accepted = false;
  try {
    accepted = await deliver(deps, ev, opts);
  } catch (e) {
    if (!accepted)
      await deps.pool
        .query("UPDATE events SET status = 'received', sending_since = NULL WHERE id = $1", [ev.id])
        .catch(() => {});
    throw e;
  }
}

async function deliver(deps: Deps, ev: any, opts: { lastAttempt?: boolean }): Promise<boolean> {
  const tenant = await getTenant(deps.pool, deps.config.encryptionKey, ev.tenant_id);
  if (!tenant || !tenant.active) {
    await finish(deps, ev.id, 'skipped', 'tenant_inativo');
    return false;
  }

  const payload = ev.payload as { phone: string; optIn?: boolean };
  let contact = await upsertContact(deps.pool, tenant.id, payload.phone);
  if (contact.optedOutAt) {
    await finish(deps, ev.id, 'skipped', 'opt_out');
    return false;
  }
  if (!contact.optedInAt && payload.optIn === true) {
    await deps.pool.query('UPDATE contacts SET opted_in_at = COALESCE(opted_in_at, $2) WHERE id=$1', [
      contact.id,
      deps.now(),
    ]);
    contact = { ...contact, optedInAt: deps.now() };
  }
  if (!contact.optedInAt) {
    await finish(deps, ev.id, 'skipped', 'sem_opt_in');
    return false;
  }

  const tpl = await getTemplate(deps.pool, tenant.id, ev.type);
  if (!tpl) {
    await finish(deps, ev.id, 'failed', 'template_not_configured');
    return false;
  }

  const creds = { phoneNumberId: tenant.waPhoneNumberId, accessToken: tenant.waAccessToken };
  const windowOpen = isWindowOpen(contact, deps.now());
  let body: string | null = null;
  let params: string[] = [];
  try {
    if (windowOpen) body = renderFallback(tpl, payload);
    else params = renderTemplateParams(tpl, payload);
  } catch (e) {
    if (e instanceof MissingVariableError) {
      await finish(deps, ev.id, 'failed', e.message);
      return false;
    }
    throw e;
  }

  const res = windowOpen
    ? await deps.channel.sendText(creds, recipient(contact), body!)
    : await deps.channel.sendTemplate(creds, recipient(contact), tpl.waTemplateName, tpl.language, params);

  if (!res.ok) {
    if (res.permanent || opts.lastAttempt) {
      await finish(deps, ev.id, 'failed', res.error);
      return false;
    }
    throw new TemporaryError(res.error);
  }

  // A Meta aceitou: daqui em diante nada pode provocar reenvio.
  try {
    await insertMessage(deps.pool, {
      tenantId: tenant.id,
      contactId: contact.id,
      direction: 'out',
      kind: windowOpen ? 'text' : 'template',
      body: windowOpen ? body : safeFallback(tpl, payload, params),
      templateName: windowOpen ? null : tpl.waTemplateName,
      wamid: res.wamid,
      status: 'sent',
      eventId: ev.id,
    });
  } catch (e) {
    console.error('[notify] enviado, mas falhou ao registrar a mensagem', ev.id, e);
  }
  await finish(deps, ev.id, 'sent').catch((e) =>
    console.error('[notify] enviado, mas falhou ao marcar o evento', ev.id, e),
  );
  return true;
}

function safeFallback(tpl: Parameters<typeof renderFallback>[0], payload: object, params: string[]): string {
  try {
    return renderFallback(tpl, payload);
  } catch {
    return params.join(' | ');
  }
}
