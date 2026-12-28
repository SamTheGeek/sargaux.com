/** POST /api/admin/auth/sign-in { response }: a passkey answer in, an admin session out. */
import type { APIRoute } from 'astro';
import { issueGuestCookie } from '../../../../lib/admin/guest-cookie';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { verifySignIn } from '../../../../lib/admin/passkeys';
import { startSession } from '../../../../lib/admin/session';
import { store } from '../../../../lib/store';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-sign-in', 20);
  if (tooMany) return tooMany;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  const verified = await verifySignIn(site, body?.response);
  if (!verified) return fail(401, 'unauthorized', 'That passkey didn’t work.');

  await startSession(context, site, { adminId: verified.adminId, passkeyId: verified.passkeyId });
  await issueGuestCookie(context.cookies, site, verified.guestId, (id) => store.getGuestById(id));
  return json({ ok: true });
});
