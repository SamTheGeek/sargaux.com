/**
 * POST /api/admin/send-email
 *
 * Send any registered email template to a specified list of guests (by Notion ID).
 * Useful for reminders, visa notices, logistics updates, etc.
 * Requires Authorization: Bearer {ADMIN_SECRET} header.
 *
 * Body: {
 *   templateId: TemplateName,
 *   guestIds: string[],
 *   templateData?: Record<string, string>   // extra data passed to the template fn
 * }
 * Response: { sent, failed, noEmail }
 */

import type { APIRoute } from 'astro';
import { fetchAllGuests, getSiteTextOrExported } from '../../../lib/store';
import { excludeTestGuests } from '../../../lib/test-guests';
import { sendToGuests, withRecipient } from '../../../lib/email';
import { AUTOMATIC, emailLanguage, TEMPLATES } from '../../../lib/email-templates';
import type { EmailTemplate, TemplateName } from '../../../lib/email-templates';
import { isEnabled } from '../../../config/features';
import { requireAdminAuth } from '../../../lib/admin-auth';
import { checkRateLimit, clientIp, rateLimitResponse } from '../../../lib/rate-limit';

export const POST: APIRoute = async ({ request }) => {
  const ip = clientIp(request);
  const limit = checkRateLimit(`admin:${ip}`, 10, 15 * 60 * 1000);
  if (!limit.ok) return rateLimitResponse(limit.retryAfterSec);

  const unauthorized = requireAdminAuth(request, '/api/admin/send-email');
  if (unauthorized) return unauthorized;

  // Parse body
  let body: { templateId?: string; guestIds?: unknown; templateData?: Record<string, string> };
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Validate templateId
  const templateId = body.templateId as TemplateName;
  if (!templateId || !(templateId in TEMPLATES)) {
    return new Response(
      JSON.stringify({
        error: `Invalid templateId. Must be one of: ${Object.keys(TEMPLATES).join(', ')}`,
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Validate guestIds
  if (!Array.isArray(body.guestIds) || body.guestIds.length === 0) {
    return new Response(
      JSON.stringify({ error: 'guestIds must be a non-empty array' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
  // Dedupe so a repeated ID in the payload can't double-mail a guest
  const guestIds = [...new Set(body.guestIds as string[])];

  // Fetch guest records
  const allGuests = excludeTestGuests(await fetchAllGuests());
  const byId = new Map(allGuests.map((g) => [g.id, g]));
  const unknownIds = guestIds.filter((id) => !byId.has(id));
  const requested = guestIds.flatMap((id) => byId.get(id) ?? []);
  const withEmail = requested.filter((g) => g.email);
  const noEmail = requested.length - withEmail.length;

  if (unknownIds.length > 0) {
    console.warn(
      `send-email: ${unknownIds.length} guestId(s) not found (or excluded as test guests): ${unknownIds.join(', ')}`
    );
  }
  if (noEmail > 0) {
    console.warn(`send-email: ${noEmail} guest(s) have no email on file and will be skipped`);
  }

  const guestList = withEmail.map((g) => ({ email: g.email!, name: g.name, country: g.country }));

  // Skipped if emailEnabled is off
  if (!isEnabled('global.emailEnabled')) {
    return new Response(
      JSON.stringify({
        sent: 0,
        failed: 0,
        noEmail,
        unknownIds,
        skipped: true,
        reason: 'emailEnabled feature flag is off',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // templateData arrives as untyped JSON, so the per-template parameter types
  // can't be checked here — the double assertion is the honest admission of that.
  const templateFn = TEMPLATES[templateId] as unknown as (
    params: Record<string, unknown>
  ) => EmailTemplate;
  const templateData = body.templateData ?? {};

  const automatic = AUTOMATIC[templateId];
  const texts = (await getSiteTextOrExported()).emails;
  const words = (country?: string | null) => automatic && { texts, lang: emailLanguage(automatic, texts, country) };

  const { sent, failed } = await sendToGuests(
    guestList,
    (guest) => withRecipient(guest, templateFn({ guestName: guest.name, ...templateData, ...words(guest.country) })),
    { delayMs: 600 } // Resend allows 2 req/s
  );

  return new Response(
    JSON.stringify({ sent, failed, noEmail, unknownIds }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
};
