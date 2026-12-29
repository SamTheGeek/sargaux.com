/**
 * POST /api/admin/auth/viewer
 *
 *   { add: guestId }     lets a guest look at guests and RSVPs; answers with their one-time link
 *   { remove: adminId }  ends all of a viewer's access
 *
 * Admins only.
 */
import type { APIRoute } from 'astro';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { requireRecentPasskey } from '../../../../lib/admin/session';
import { isUuid } from '../../../../lib/admin/tokens';
import { addViewer, removeViewer } from '../../../../lib/admin/viewers';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-viewer', 20);
  if (tooMany) return tooMany;
  const admin = await requireRecentPasskey(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);

  if (isUuid(body?.add)) {
    const made = await addViewer(site, body.add, admin);
    return made ? json(made) : fail(400, 'not_possible', 'That guest can’t be added. They may already have access.');
  }
  if (isUuid(body?.remove)) {
    return (await removeViewer(body.remove, admin)) ? json({ ok: true }) : fail(404, 'not_found');
  }
  return fail(400, 'invalid_request');
});
