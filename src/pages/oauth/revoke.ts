/** POST /oauth/revoke (RFC 7009). Always 200, so it can't be used to test whether a token is real. */
import type { APIRoute } from 'astro';
import { fail, guarded, json, limited, readText } from '../../lib/admin/http';
import { siteFor } from '../../lib/admin/site';
import { revokeToken } from '../../lib/oauth/tokens';

export const POST: APIRoute = guarded(async ({ request, url }) => {
  const tooMany = limited(request, 'oauth-revoke', 60);
  if (tooMany) return tooMany;
  if (!siteFor(url)) return fail(404, 'not_found');
  const isForm = request.headers.get('content-type')?.toLowerCase().startsWith('application/x-www-form-urlencoded');
  const text = isForm ? await readText(request, 16 * 1024) : null;
  if (text === null) return fail(400, 'invalid_request');
  await revokeToken(new URLSearchParams(text));
  return json({});
});
