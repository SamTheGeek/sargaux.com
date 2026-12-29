/** POST /api/admin/auth/link { adminId }: a one-time link to add a passkey. Admins can make one for anyone, viewers only for themselves. */
import type { APIRoute } from 'astro';
import { getDb } from '../../../../db/client';
import { createEnrollmentLink } from '../../../../lib/admin/enrollment';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { isUuid } from '../../../../lib/admin/tokens';
import { requirePersonWithPasskey } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-link', 10);
  if (tooMany) return tooMany;
  const person = await requirePersonWithPasskey(context);
  if (person instanceof Response) return person;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  const allowed = isUuid(body?.adminId) && (person.role === 'owner' || body.adminId === person.adminId);
  const made = allowed && (await createEnrollmentLink(getDb(), site, body!.adminId as string, person.adminId));
  return made ? json(made) : fail(400, 'invalid_request');
});
