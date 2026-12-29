/**
 * POST /api/admin/auth/revoke { kind: 'passkey' | 'session' | 'app', id }
 *
 * Passkeys need a recent passkey check, so a stolen session can't lock both
 * admins out. Viewers can only revoke what is theirs. Ending a session or an app only ever reduces access.
 */
import type { APIRoute } from 'astro';
import { revokeApp, revokePasskey, revokeSession } from '../../../../lib/admin/access-list';
import { fail, guarded, json, readJson } from '../../../../lib/admin/http';
import { requirePerson, requirePersonWithPasskey } from '../../../../lib/admin/session';
import { isUuid } from '../../../../lib/admin/tokens';

export const POST: APIRoute = guarded(async (context) => {
  const person = await requirePerson(context);
  if (person instanceof Response) return person;
  const body = await readJson(context.request);
  const id = body?.id;

  let revoked = false;
  if (body?.kind === 'passkey' && typeof id === 'string' && /^[\w-]+$/.test(id)) {
    const recent = await requirePersonWithPasskey(context);
    if (recent instanceof Response) return recent;
    revoked = await revokePasskey(id, person);
  } else if (body?.kind === 'session' && isUuid(id)) {
    revoked = await revokeSession(id, person);
  } else if (body?.kind === 'app' && isUuid(id)) {
    revoked = await revokeApp(id, person);
  } else {
    return fail(400, 'invalid_request');
  }
  return revoked ? json({ ok: true }) : fail(404, 'not_found');
});
