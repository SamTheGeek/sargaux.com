/**
 * POST /api/admin/email/approve { id, response }
 *
 * Approves one draft exactly as its page showed it. `response` is a passkey answer
 * for that text, those people and their addresses. Sends nothing: see `send.ts`.
 */
import type { APIRoute } from 'astro';
import { approvalProblem, approveDraft, reviewDraft } from '../../../../lib/guest-email';
import { fail, guarded, json, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { verifyConfirm } from '../../../../lib/admin/passkeys';
import { requireAdmin } from '../../../../lib/admin/session';
import { isUuid } from '../../../../lib/admin/tokens';
import { InvalidChangeError, StaleChangeError } from '../../../../lib/store/errors';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  if (!isUuid(body?.id)) return fail(400, 'invalid_request');

  try {
    const view = await reviewDraft(body.id);
    const problem = approvalProblem(view);
    if (problem) return fail(409, 'not_ready', problem);
    if (!(await verifyConfirm(site, admin, view.approvalSubject, body.response))) {
      return fail(403, 'not_confirmed', 'That approval doesn’t match this email as it is now. Reload the page and check it again.');
    }
    await approveDraft(view.draft.id, view.approvalSubject, admin);
    return json({ ok: true });
  } catch (error) {
    if (error instanceof InvalidChangeError || error instanceof StaleChangeError) return fail(409, 'refused', error.message);
    throw error;
  }
});
