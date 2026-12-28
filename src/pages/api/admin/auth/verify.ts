/** POST /api/admin/auth/verify { response }: "it's still me". Opens sensitive actions for five minutes. */
import type { APIRoute } from 'astro';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { REVERIFY_SUBJECT, verifyConfirm } from '../../../../lib/admin/passkeys';
import { markVerified, requireAdmin } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-verify', 20);
  if (tooMany) return tooMany;
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  if (!(await verifyConfirm(site, admin, REVERIFY_SUBJECT, body?.response))) {
    return fail(403, 'passkey_failed', 'That passkey didn’t work.');
  }
  await markVerified(admin);
  return json({ ok: true });
});
