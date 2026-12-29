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
import { requirePerson } from '../../../../lib/admin/session';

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
    const person = await requirePerson(context);
    if (person instanceof Response) return person;
    const subject = body.subject ?? REVERIFY_SUBJECT;
    if (typeof subject !== 'string' || !subject || subject.length > 500) return fail(400, 'invalid_request');
    // Everything else that takes a confirmation is an admin's to approve.
    if (person.role !== 'owner' && subject !== REVERIFY_SUBJECT) return fail(403, 'forbidden');
    return json(await confirmOptions(site, person, subject));
  }
  return fail(400, 'invalid_request');
});
