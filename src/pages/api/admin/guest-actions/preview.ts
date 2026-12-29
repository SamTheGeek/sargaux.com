/** POST /api/admin/guest-actions/preview { input }: what a guest action would do. Changes nothing. */
import type { APIRoute } from 'astro';
import { explained, toQuestion } from '../../../../lib/admin/changes';
import { fail, guarded, json, readJson } from '../../../../lib/admin/http';
import { requireAdmin } from '../../../../lib/admin/session';
import { guestActions } from '../../../../lib/store/actions';
import type { GuestActionInput } from '../../../../lib/store/contract';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const input = (await readJson(context.request))?.input;
  if (typeof input !== 'object' || input === null) return fail(400, 'invalid_request');
  // `preview` checks every part of the input itself.
  return explained(async () => json({ question: toQuestion(await guestActions.preview(input as GuestActionInput)) }));
});
