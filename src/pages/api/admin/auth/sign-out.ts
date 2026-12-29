/** POST /api/admin/auth/sign-out: ends this admin session. The guest sign-in is separate and stays. */
import type { APIRoute } from 'astro';
import { guarded, json, requireOwnPage } from '../../../../lib/admin/http';
import { endSession } from '../../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  await endSession(context, site);
  return json({ ok: true });
});
