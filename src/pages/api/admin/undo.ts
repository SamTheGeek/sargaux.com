/** POST /api/admin/undo { batchId }: reverses everything one change did. Undoing an undo is allowed. */
import type { APIRoute } from 'astro';
import { actorFor, respondToChange } from '../../../lib/admin/changes';
import { fail, guarded, readJson } from '../../../lib/admin/http';
import { requireAdmin } from '../../../lib/admin/session';
import { guestActions } from '../../../lib/store/actions';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const batchId = (await readJson(context.request))?.batchId;
  if (typeof batchId !== 'string') return fail(400, 'invalid_request');
  return respondToChange(context, () => guestActions.undo(batchId, actorFor(admin)));
});
