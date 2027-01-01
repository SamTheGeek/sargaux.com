/** POST /api/admin/address-check { address, apartment } → what Google makes of it. Saves nothing. */
import type { APIRoute } from 'astro';
import { checkAddress } from '../../../lib/admin/address-check';
import { fail, guarded, json, readJson } from '../../../lib/admin/http';
import { requireAdmin } from '../../../lib/admin/session';

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const { address, apartment = '' } = (await readJson(context.request)) ?? {};
  if (typeof address !== 'string' || typeof apartment !== 'string' || !address.trim()) return fail(400, 'invalid_request');
  return json(await checkAddress({ address: address.trim(), apartment: apartment.trim() }));
});
