/**
 * POST /api/admin/email/send { id }
 *
 * Emails the next few people on an approved draft. The page calls it until `done`,
 * because emailing everyone takes longer than one function may run.
 */
import type { APIRoute } from 'astro';
import { sendEmail } from '../../../../lib/email';
import { sendNext } from '../../../../lib/guest-email';
import { fail, guarded, json, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { requireAdmin } from '../../../../lib/admin/session';
import { isUuid } from '../../../../lib/admin/tokens';
import { InvalidChangeError, StaleChangeError } from '../../../../lib/store/errors';
import { postgresBackend } from '../../../../lib/store/flags';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  if (!isUuid(body?.id)) return fail(400, 'invalid_request');
  // After a rollback the site reads Notion, so who is invited here may be out of date.
  if (!postgresBackend()) return fail(503, 'not_in_use', 'The wedding site is not using this database.');
  try {
    return json(await sendNext(body.id, sendEmail));
  } catch (error) {
    if (error instanceof InvalidChangeError || error instanceof StaleChangeError) return fail(409, 'refused', error.message);
    throw error;
  }
});
