/** POST /api/admin/email/test-automatic { sample, lang }: an automatic email, to Sam and Margaux only. */
import type { APIRoute } from 'astro';
import { isSample, sendSample } from '../../../../lib/admin/automatic-emails';
import { fail, guarded, json, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { requireAdmin } from '../../../../lib/admin/session';
import { sendEmail } from '../../../../lib/email';
import { InvalidChangeError } from '../../../../lib/store/errors';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  if (!isSample(body?.sample) || (body.lang !== 'en' && body.lang !== 'fr')) return fail(400, 'invalid_request');
  try {
    return json({ sentTo: await sendSample(body.sample, body.lang, sendEmail) });
  } catch (error) {
    if (error instanceof InvalidChangeError) return fail(409, 'refused', error.message);
    throw error;
  }
});
