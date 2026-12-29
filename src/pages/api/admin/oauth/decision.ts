/**
 * POST /api/admin/oauth/decision { query, approve }: the answer from the
 * consent page. The request is checked again from scratch, so only what the
 * server itself accepts can be approved.
 */
import type { APIRoute } from 'astro';
import { fail, guarded, json, readJson, requireOwnPage } from '../../../../lib/admin/http';
import { requirePerson, requirePersonWithPasskey } from '../../../../lib/admin/session';
import { answerUrl, approve, checkAuthorizeRequest } from '../../../../lib/oauth/authorize';

export const POST: APIRoute = guarded(async (context) => {
  const person = await requirePerson(context);
  if (person instanceof Response) return person;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  if (typeof body?.query !== 'string' || typeof body.approve !== 'boolean') return fail(400, 'invalid_request');

  const checked = await checkAuthorizeRequest(site, new URLSearchParams(body.query), person.role);
  if (checked.kind === 'refuse') return fail(400, 'invalid_request', checked.message);
  if (checked.kind === 'redirect') return json({ location: checked.location });
  const { request } = checked;
  if (!body.approve) {
    return json({ location: answerUrl(site, request.redirectUri, request.state, { error: 'access_denied' }) });
  }
  const recent = await requirePersonWithPasskey(context);
  if (recent instanceof Response) return recent;
  return json({ location: await approve(site, person.adminId, request) });
});
