/**
 * POST /api/admin/email/words { op: 'approve', id, response } or { op: 'discard', id }
 *
 * New words for an automatic email, suggested by an assistant. `response` is a passkey
 * answer for exactly the words the page showed.
 */
import type { APIRoute } from 'astro';
import { explained, respondToChange } from '../../../../lib/admin/changes';
import { approveWords, discardWords, loadSuggestion } from '../../../../lib/admin/email-words';
import { fail, guarded, json, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { verifyConfirm } from '../../../../lib/admin/passkeys';
import { requireAdmin } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  const id = body?.id;
  if (typeof id !== 'string') return fail(400, 'invalid_request');

  if (body?.op === 'discard') {
    return explained(async () => {
      await discardWords(id);
      return json({ ok: true });
    });
  }
  if (body?.op !== 'approve') return fail(400, 'invalid_request');
  const suggestion = await loadSuggestion(id);
  if (!suggestion || suggestion.stale) return fail(409, 'not_ready', 'This suggestion can’t be used any more. Reload the page.');
  if (!(await verifyConfirm(site, admin, suggestion.subject, body.response))) {
    return fail(403, 'not_confirmed', 'That approval doesn’t match these words. Reload the page and check them again.');
  }
  return respondToChange(context, () => approveWords(id, suggestion.subject, admin), 'siteText');
});
