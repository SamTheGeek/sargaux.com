/**
 * POST /api/admin/guest-actions/apply { input, code }: carries out a previewed
 * action. `code` comes from the preview; without a matching one it is refused.
 */
import type { APIRoute } from 'astro';
import { actorFor, respondToChange } from '../../../../lib/admin/changes';
import { fail, guarded, readJson } from '../../../../lib/admin/http';
import { requireAdmin } from '../../../../lib/admin/session';
import { guestActions } from '../../../../lib/store/actions';
import type { GuestActionInput } from '../../../../lib/store/contract';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const body = await readJson(context.request);
  const { input, code } = body ?? {};
  if (typeof input !== 'object' || input === null || typeof code !== 'string') return fail(400, 'invalid_request');
  return respondToChange(context, () => guestActions.apply(input as GuestActionInput, actorFor(admin), code));
});
