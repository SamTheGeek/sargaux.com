/** POST /api/admin/auth/verify { response }: "it's still me". Opens sensitive actions for five minutes. */
import type { APIRoute } from 'astro';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { REVERIFY_SUBJECT, verifyConfirm } from '../../../../lib/admin/passkeys';
import { markVerified, requirePerson } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-verify', 20);
  if (tooMany) return tooMany;
  const person = await requirePerson(context);
  if (person instanceof Response) return person;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  if (!(await verifyConfirm(site, person, REVERIFY_SUBJECT, body?.response))) {
    return fail(403, 'passkey_failed', 'That passkey didn’t work.');
  }
  await markVerified(person);
  return json({ ok: true });
});
