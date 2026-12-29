/** POST /api/admin/auth/link { adminId }: a one-time link to add a passkey, for either admin. */
import type { APIRoute } from 'astro';
import { getDb } from '../../../../db/client';
import { ENROLLMENT_MINUTES, createEnrollmentLink } from '../../../../lib/admin/enrollment';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { isUuid } from '../../../../lib/admin/tokens';
import { requireRecentPasskey } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-link', 10);
  if (tooMany) return tooMany;
  const admin = await requireRecentPasskey(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  const link = isUuid(body?.adminId) && (await createEnrollmentLink(getDb(), site, body.adminId, admin.adminId));
  return link ? json({ link, minutes: ENROLLMENT_MINUTES }) : fail(400, 'invalid_request');
});
