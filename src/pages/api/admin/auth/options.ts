/**
 * POST /api/admin/auth/options: starts a passkey ceremony.
 *
 *   { purpose: 'sign-in' }                    anyone
 *   { purpose: 'enroll', token }              whoever holds a one-time link
 *   { purpose: 'confirm', subject? }          signed in; no subject = "it's still me"
 */
import type { APIRoute } from 'astro';
import { enrollmentOptions } from '../../../../lib/admin/enrollment';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { REVERIFY_SUBJECT, confirmOptions, signInOptions } from '../../../../lib/admin/passkeys';
import { requireAdmin } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-options', 40);
  if (tooMany) return tooMany;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);

  if (body?.purpose === 'sign-in') return json(await signInOptions(site));
  if (body?.purpose === 'enroll') {
    const options = await enrollmentOptions(site, body.token);
    return options ? json(options) : fail(410, 'link_expired', 'This link has expired or was already used.');
  }
  if (body?.purpose === 'confirm') {
    const admin = await requireAdmin(context);
    if (admin instanceof Response) return admin;
    const subject = body.subject ?? REVERIFY_SUBJECT;
    if (typeof subject !== 'string' || !subject || subject.length > 500) return fail(400, 'invalid_request');
    return json(await confirmOptions(site, admin, subject));
  }
  return fail(400, 'invalid_request');
});
