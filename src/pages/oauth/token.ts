/** POST /oauth/token. Called by the apps' servers, so it is exempt from the cross-site check and reads no cookie. */
import type { APIRoute } from 'astro';
import { fail, guarded, json, limited, readText } from '../../lib/admin/http';
import { siteFor } from '../../lib/admin/site';
import { exchangeToken } from '../../lib/oauth/tokens';

export const POST: APIRoute = guarded(async ({ request, url }) => {
  // Generous: all of Claude's users, or ChatGPT's, share a few addresses.
  const tooMany = limited(request, 'oauth-token', 120);
  if (tooMany) return tooMany;
  const site = siteFor(url);
  if (!site) return fail(404, 'not_found');
  if (request.headers.has('authorization')) return fail(401, 'invalid_client');
  const isForm = request.headers.get('content-type')?.toLowerCase().startsWith('application/x-www-form-urlencoded');
  const text = isForm ? await readText(request, 16 * 1024) : null;
  if (text === null) return fail(400, 'invalid_request');

  const result = await exchangeToken(site, new URLSearchParams(text));
  if (result.ok) return json(result.body, 200, { Pragma: 'no-cache' });
  return fail(result.error === 'invalid_client' ? 401 : 400, result.error);
});
