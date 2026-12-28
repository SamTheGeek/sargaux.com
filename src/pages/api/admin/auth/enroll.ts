/** POST /api/admin/auth/enroll { token, response, label }: adds one passkey. Doesn't sign anyone in. */
import type { APIRoute } from 'astro';
import { completeEnrollment } from '../../../../lib/admin/enrollment';
import { fail, guarded, json, limited, readJson, requireOwnPage } from '../../../../lib/admin/http';

export const POST: APIRoute = guarded(async (context) => {
  const tooMany = limited(context.request, 'admin-enroll', 10);
  if (tooMany) return tooMany;
  const site = requireOwnPage(context);
  if (site instanceof Response) return site;
  const body = await readJson(context.request);
  const label = typeof body?.label === 'string' ? body.label : '';
  const added = await completeEnrollment(site, body?.token, body?.response, label);
  return added
    ? json({ ok: true })
    : fail(400, 'enrollment_failed', 'The passkey wasn’t added. The link may have expired or been used.');
});
