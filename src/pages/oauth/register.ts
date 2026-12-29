/** POST /oauth/register (RFC 7591), for an app that doesn't use a client document. */
import type { APIRoute } from 'astro';
import { fail, guarded, json, limited, readJson } from '../../lib/admin/http';
import { siteFor } from '../../lib/admin/site';
import { registerClient } from '../../lib/oauth/clients';

export const POST: APIRoute = guarded(async ({ request, url }) => {
  const tooMany = limited(request, 'oauth-register', 20);
  if (tooMany) return tooMany;
  if (!siteFor(url)) return fail(404, 'not_found');
  const metadata = await readJson(request, 16 * 1024);
  if (!metadata) return fail(400, 'invalid_client_metadata');
  const result = await registerClient(metadata);
  return result.ok ? json(result.body, 201) : fail(400, result.error);
});
