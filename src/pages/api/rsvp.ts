/**
 * RSVP API endpoint
 *
 * POST /api/rsvp - Submit or update an RSVP
 * GET /api/rsvp?event=nyc|france - Fetch existing RSVP for pre-fill
 * DELETE /api/rsvp?event=nyc|france - Delete RSVP (gated: feature flag or admin Bearer)
 */

import { promises as dnsPromises } from 'node:dns';
import type { APIRoute } from 'astro';
import {
  getAuthenticatedGuest,
  createSessionToken,
  AUTH_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
} from '../../lib/auth';
import {
  submitRSVP,
  getLatestRSVPForParty,
  deleteRSVP,
  getGuestEvents,
  getGuestParty,
  getGuestById,
  getGuestByIdUncached,
  getRsvpParty,
  getSiteTextOrExported,
  HOUSEHOLD_CHANGED_MESSAGE,
  InvalidChangeError,
  StaleChangeError,
} from '../../lib/store';
import { isEnabled, features } from '../../config/features';
import { sendToGuests, withRecipient } from '../../lib/email';
import { emailLanguage, rsvpConfirmation } from '../../lib/email-templates';
import { generateToken } from '../../lib/calendar';
import { generateAndStoreICSForGuest } from '../../lib/ics-generator';
import { normalize } from '../../lib/normalize';
import { verifyAdminBearer } from '../../lib/admin-auth';
import { rsvpMaintenanceResponse } from '../../lib/rsvp-maintenance';
import { checkRateLimit, clientIp, rateLimitResponse } from '../../lib/rate-limit';
import { readRsvpBody } from '../../lib/rsvp-body';
import { memberAttendedResponse } from '../../lib/rsvp-attendance';
import { prowlEnabled, rsvpNotification, sendProwl } from '../../lib/prowl';
import type { EventRecord } from '../../types';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i;
/** Hard cap on JSON-serialized `details` blob to prevent oversized Notion writes. */
const DETAILS_MAX_BYTES = 8_192;
/**
 * Cap on free-text fields (`dietary`, `message`). Notion rejects a single
 * rich_text content block over 2,000 chars, and notion.ts writes each of
 * these as one block — anything larger would turn into a 500.
 */
const TEXT_FIELD_MAX_CHARS = 2_000;
/** Cap on a submitted guest display name persisted back to the Notion Guest List. */
const NAME_MAX_CHARS = 100;

function normalizeOptionalEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

async function hasMxRecord(email: string): Promise<boolean> {
  try {
    const domain = email.split('@')[1];
    if (!domain) return false;
    const records = await dnsPromises.resolveMx(domain);
    return records.length > 0;
  } catch {
    return false;
  }
}

function jsonError(status: number, error: string, extra?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Bind session cookie identity to the live Notion record.
 * Rejects forged notionId + mismatched display name.
 */
async function bindSessionToNotion(
  auth: NonNullable<ReturnType<typeof getAuthenticatedGuest>>,
  guestId: string
): Promise<Response | null> {
  try {
    const record = await getGuestById(guestId);
    if (!record) {
      return jsonError(401, 'Invalid session');
    }
    if (normalize(auth.guest) !== record.normalizedName) {
      return jsonError(401, 'Invalid session');
    }
  } catch (error) {
    console.error('Session Notion bind failed:', error);
    return jsonError(500, 'Failed to verify session');
  }
  return null;
}

/**
 * POST - Submit or update an RSVP
 */
export const POST: APIRoute = async ({ request, cookies, cache }) => {
  const ip = clientIp(request);
  const limit = checkRateLimit(`rsvp:${ip}`, 30, 60_000);
  if (!limit.ok) return rateLimitResponse(limit.retryAfterSec);

  if (features.global.rsvpMaintenance) return rsvpMaintenanceResponse();

  const authCookie = cookies.get('sargaux_auth');
  if (!authCookie) {
    return jsonError(401, 'Unauthorized');
  }

  const auth = getAuthenticatedGuest(cookies);
  if (!auth) {
    return jsonError(401, 'Invalid session');
  }

  const guestId = auth.notionId;
  if (!guestId) {
    return jsonError(400, 'Notion backend required for RSVPs');
  }

  const bindError = await bindSessionToNotion(auth, guestId);
  if (bindError) return bindError;

  const read = await readRsvpBody(request);
  if ('error' in read) return jsonError(400, read.error);
  const { body } = read;

  if (!body.event || !['nyc', 'france'].includes(body.event)) {
    return jsonError(400, 'Invalid event (must be "nyc" or "france")');
  }

  // Post-event lock: the form is gone, but a saved tab or a hand-rolled POST
  // must not be able to change an NYC answer after the event either.
  if (body.event === 'nyc' && features.nyc.rsvpLocked) {
    return jsonError(403, 'NYC RSVPs are closed');
  }

  if (body.details !== undefined && body.details !== null) {
    if (typeof body.details !== 'object' || Array.isArray(body.details)) {
      return jsonError(400, 'details must be an object');
    }
    try {
      const size = Buffer.byteLength(JSON.stringify(body.details), 'utf8');
      if (size > DETAILS_MAX_BYTES) {
        return jsonError(400, 'details payload too large');
      }
    } catch {
      return jsonError(400, 'details payload too large');
    }
    // Free-text detail fields (France allergens) get the same cap as dietary/
    // message — bounded inputs, friendly 400 instead of a failure downstream.
    for (const [key, value] of Object.entries(body.details)) {
      if (typeof value === 'string' && value.length > TEXT_FIELD_MAX_CHARS) {
        return jsonError(400, `${key} payload too large`);
      }
    }
    // France nights on site drive Guest List checkboxes — booleans only.
    for (const key of ['stayingFriday', 'stayingSaturday'] as const) {
      const value: unknown = (body.details as Record<string, unknown>)[key];
      if (value !== undefined && typeof value !== 'boolean') {
        return jsonError(400, `${key} must be a boolean`);
      }
    }
  }

  // Free-text fields flow into Notion rich_text blocks and the confirmation
  // email — reject non-strings and oversized values instead of 500ing later.
  for (const field of ['dietary', 'message'] as const) {
    const value: unknown = body[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      return jsonError(400, `${field} must be a string`);
    }
    if (value.length > TEXT_FIELD_MAX_CHARS) {
      return jsonError(400, `${field} payload too large`);
    }
  }

  const sendConfirmation = body.sendConfirmation === true;

  let party;
  try {
    party = await getRsvpParty(guestId, body.event);
  } catch (error) {
    console.error('Failed to load guest party for RSVP:', error);
    return jsonError(500, 'Failed to load guest party details');
  }

  // Event access is validated against the live Notion record, never the
  // session cookie — a 90-day cookie can go stale if invitations change.
  const primaryGuest = party.find((member) => member.id === guestId);
  const liveInvitations = primaryGuest?.eventInvitations ?? [];
  if (!liveInvitations.includes(body.event)) {
    return jsonError(403, 'Forbidden for this event');
  }

  // Validate guestsAttending. When an entry carries a guestId it must belong to
  // this party (that member's name may be edited on the form and persisted);
  // otherwise the name must match the party roster (legacy clients without ids).
  const partyIdSet = new Set(party.map((m) => m.id));
  const partyNames = new Set(party.map((m) => m.normalizedName));

  // On Postgres a household can be split, merged or changed while a form is
  // open. A form that names the signed-in guest but not exactly this party is
  // such a form, so say what to do. submitRSVP checks again under a lock.
  if (features.global.postgresBackend) {
    const submittedIds = new Set(
      body.guestsAttending.map((entry: { guestId?: unknown } | null) => entry?.guestId).filter((id) => id !== undefined)
    );
    if (submittedIds.has(guestId) && (submittedIds.size !== partyIdSet.size || [...partyIdSet].some((id) => !submittedIds.has(id)))) {
      return jsonError(409, HOUSEHOLD_CHANGED_MESSAGE);
    }
  }
  for (const entry of body.guestsAttending) {
    if (!entry || typeof entry.name !== 'string') {
      return jsonError(400, 'guestsAttending entries must include a name');
    }
    const trimmedName = entry.name.trim();
    if (trimmedName.length === 0 || trimmedName.length > NAME_MAX_CHARS) {
      return jsonError(400, 'guestsAttending includes an invalid name');
    }
    if (entry.guestId !== undefined) {
      if (typeof entry.guestId !== 'string' || !partyIdSet.has(entry.guestId)) {
        return jsonError(400, 'guestsAttending includes a guest outside this party');
      }
    } else if (!partyNames.has(normalize(trimmedName))) {
      return jsonError(400, 'guestsAttending includes a name outside this party');
    }
  }

  // A stored response's `Status` is derived from this submission, while its
  // `Guest` relation is the whole party — readers can only trust Status to
  // describe the relation if the submission covers every member. The form
  // always submits every [data-guest-row], so a gap means a hand-rolled
  // payload; reject it rather than store a row whose Status speaks for fewer
  // people than it relates to. Only enforced for id-threaded submissions,
  // since a legacy client without ids cannot be checked this way.
  const threadsGuestIds = body.guestsAttending.some(
    (entry: { guestId?: unknown }) => typeof entry.guestId === 'string'
  );
  if (threadsGuestIds) {
    const covered = new Set(
      body.guestsAttending
        .map((entry: { guestId?: string }) => entry.guestId)
        .filter((id: string | undefined): id is string => typeof id === 'string')
    );
    const uncovered = party.find((member) => !covered.has(member.id));
    if (uncovered) {
      return jsonError(400, 'guestsAttending must include every member of the party');
    }
  }

  // eventsAttending must be ⊆ events the guest is invited to
  let invitedEventIds: Set<string>;
  try {
    const invitedEvents = await getGuestEvents(guestId);
    invitedEventIds = new Set(
      invitedEvents.filter((e) => e.wedding === body.event).map((e) => e.id)
    );
  } catch (error) {
    console.error('Failed to load guest events for RSVP validation:', error);
    return jsonError(500, 'Failed to validate events');
  }

  for (const eventId of body.eventsAttending) {
    if (typeof eventId !== 'string' || !invitedEventIds.has(eventId)) {
      return jsonError(400, 'eventsAttending includes an invalid event');
    }
  }

  // A submission that attends zero events is a decline for the whole party,
  // even when the per-guest toggles were left in their default checked state —
  // the per-event dropdowns are the authoritative signal (the form's submit
  // button already reads "Regretfully Decline" in that state). Normalize
  // before writing so the response row, the Guest List write-back, and the
  // confirmation email all record the decline. Guarded on invitedEventIds so
  // a guest with no listed events can't be declined by an empty catalog.
  if (invitedEventIds.size > 0 && body.eventsAttending.length === 0) {
    body.guestsAttending = body.guestsAttending.map((entry) => ({
      ...entry,
      attending: false,
    }));
  }
  // Converse: with nobody attending, no events are attended either.
  if (!body.guestsAttending.some((entry) => entry.attending)) {
    body.eventsAttending = [];
  }

  const partyById = new Map(party.map((guest) => [guest.id, guest]));
  const submittedGuestEmails = new Map<string, string | undefined>();

  if (Array.isArray(body.guestEmails)) {
    for (const entry of body.guestEmails) {
      if (!entry || typeof entry.guestId !== 'string') {
        return jsonError(400, 'guestEmails entries must include a guestId');
      }

      if (!partyById.has(entry.guestId)) {
        return jsonError(400, 'guestEmails includes a guest outside this party');
      }

      const normalizedEmail = normalizeOptionalEmail(entry.email);
      if (normalizedEmail && !EMAIL_PATTERN.test(normalizedEmail)) {
        const guestName = partyById.get(entry.guestId)?.name ?? entry.name ?? 'this guest';
        return jsonError(400, `Enter a valid email address for ${guestName}.`, {
          fieldGuestId: entry.guestId,
        });
      }

      submittedGuestEmails.set(entry.guestId, normalizedEmail);
    }
  } else {
    const fallbackEmail = normalizeOptionalEmail(body.email);
    if (fallbackEmail) {
      if (!EMAIL_PATTERN.test(fallbackEmail)) {
        return jsonError(400, 'Enter a valid email address.');
      }
      submittedGuestEmails.set(guestId, fallbackEmail);
    }
  }

  const partyContacts = party.map((partyGuest) => ({
    id: partyGuest.id,
    name: partyGuest.name,
    currentEmail: normalizeOptionalEmail(partyGuest.email),
    email: submittedGuestEmails.has(partyGuest.id)
      ? submittedGuestEmails.get(partyGuest.id)
      : normalizeOptionalEmail(partyGuest.email),
  }));

  if (partyContacts.every((guest) => !guest.email)) {
    return jsonError(
      400,
      'At least one email address is required. We recommend adding an email address for everyone in your party.'
    );
  }

  if (isEnabled('global.rsvpRequireAllEmails')) {
    const missing = partyContacts.find((guest) => !guest.email);
    if (missing) {
      return jsonError(400, `An email address is required for ${missing.name}.`);
    }
  }

  const emailsToValidate = partyContacts.filter((guest) => guest.email);
  const mxResults = await Promise.all(
    emailsToValidate.map(async (guest) => ({
      id: guest.id,
      name: guest.name,
      valid: await hasMxRecord(guest.email!),
    }))
  );
  const invalidMx = mxResults.find((r) => !r.valid);
  if (invalidMx) {
    return jsonError(400, `Enter a valid email address for ${invalidMx.name}.`, {
      fieldGuestId: invalidMx.id,
    });
  }

  // Who was coming before, so the push to Sam can say what changed. Read now,
  // since saving replaces it. Null means a first reply, or that it couldn't be read.
  let comingBefore: string[] | null = null;
  if (prowlEnabled()) {
    try {
      const previous = await getLatestRSVPForParty(party.map((member) => member.id), body.event);
      if (previous) {
        comingBefore = party.filter((member) => memberAttendedResponse(previous, member)).map((member) => member.name);
      }
    } catch (error) {
      console.error('Failed to read the previous RSVP for the notification (non-fatal):', error);
    }
  }

  let submitted: Awaited<ReturnType<typeof submitRSVP>>;
  try {
    const emails = new Map(
      partyContacts
        .filter((guest) => submittedGuestEmails.has(guest.id) && guest.email !== guest.currentEmail)
        .map((guest) => [guest.id, guest.email ?? null])
    );
    submitted = await submitRSVP(guestId, body, undefined, emails);
  } catch (error) {
    if (error instanceof StaleChangeError) return jsonError(409, error.message);
    if (error instanceof InvalidChangeError) return jsonError(400, error.message);
    console.error('RSVP submission error:', error);
    return jsonError(500, 'Failed to submit RSVP');
  }
  const responseId = submitted.id;

  // Runs alongside the calendar and email work below, and never rejects.
  const notified = sendProwl(rsvpNotification(body, guestId, comingBefore));

  // If the authenticated guest renamed themselves, the session cookie's display
  // name no longer matches the live Notion record — re-sign it so subsequent
  // requests (bindSessionToNotion) don't fail closed with a 401. Read uncached:
  // a cache-layer read here can race the blob delete submitRSVP just issued and
  // serve the pre-rename record, silently skipping the re-sign — after which
  // the middleware's session binding logs the guest out mid-session.
  try {
    const refreshed = await getGuestByIdUncached(guestId);
    if (refreshed && normalize(refreshed.name) !== normalize(auth.guest)) {
      cookies.set(
        AUTH_COOKIE_NAME,
        createSessionToken(refreshed.name, guestId, auth.eventInvitations, auth.country),
        {
          path: '/',
          httpOnly: true,
          secure: import.meta.env.PROD,
          sameSite: 'lax',
          maxAge: SESSION_MAX_AGE_SECONDS,
        }
      );
    }
  } catch (err) {
    console.error('Post-RSVP session re-sign failed (non-fatal):', err);
  }

  try {
    // Regenerate from the response just written, not a fresh Notion query —
    // the query index can lag the write, which would rebuild every party
    // member's calendar from the answer the guest just replaced.
    await Promise.all(
      party.map((member) => generateAndStoreICSForGuest(member.id, submitted))
    );

    if (cache.enabled) {
      await Promise.all(
        party.map((member) =>
          cache.invalidate({ path: `/api/calendar/${generateToken(member.id)}.ics` })
        )
      );
    }
  } catch (err) {
    console.error('ICS regeneration after RSVP failed (non-fatal):', err);
  }

  // New York's RSVPs are closed, and there is no email for them.
  if (isEnabled('global.emailEnabled') && sendConfirmation && body.event === 'france') {
    const recipients = Array.from(
      partyContacts
        .filter((guest) => guest.email)
        .reduce((map, guest) => {
          const key = guest.email!.toLowerCase();
          if (!map.has(key)) {
            map.set(key, { id: guest.id, email: guest.email!, name: guest.name, country: partyById.get(guest.id)?.country });
          }
          return map;
        }, new Map<string, { id: string; email: string; name: string; country?: string | null }>())
        .values()
    );

    if (recipients.length > 0) {
      try {
        const attending = (body.guestsAttending ?? []).some((g: { attending?: boolean }) => g.attending);
        const guestsAttendingStr = (body.guestsAttending ?? [])
          .filter((g: { attending?: boolean }) => g.attending)
          .map((g: { name: string }) => g.name)
          .join(', ');

        let coreEvents: EventRecord[] | undefined;
        let optionalEvents: EventRecord[] | undefined;
        const attendingEventIds = new Set(body.eventsAttending ?? []);
        if (attendingEventIds.size > 0) {
          try {
            const allEvents = await getGuestEvents(guestId);
            const attended = allEvents.filter((e) => attendingEventIds.has(e.id));
            coreEvents = attended.filter((e) => e.type === 'Core');
            optionalEvents = attended.filter((e) => e.type === 'Optional');
          } catch (err) {
            console.error('Failed to fetch event names for confirmation email:', err);
          }
        }

        const texts = (await getSiteTextOrExported()).emails;
        await sendToGuests(recipients, (recipient) => {
          // Calendar links are per-guest capability URLs whose ICS holds only
          // that guest's attending events — each recipient must get their own,
          // never the submitter's (a Partial RSVP would show a partner the
          // wrong schedule, permanently, in their subscribed calendar).
          let calendarUrl: string | undefined;
          try {
            calendarUrl = `https://sargaux.com/api/calendar/${generateToken(recipient.id)}.ics`;
          } catch {
            // CALENDAR_HMAC_SECRET not set — omit calendar link gracefully
          }

          const template = rsvpConfirmation({
            guestName: recipient.name,
            texts,
            lang: emailLanguage('confirmation', texts, recipient.country),
            attending,
            guestsAttending: guestsAttendingStr,
            coreEvents,
            optionalEvents,
            dietary: body.dietary,
            calendarUrl,
          });

          return withRecipient(recipient, template);
        });
      } catch (err) {
        console.error('Failed to send RSVP confirmation email:', err);
      }
    }
  }

  // Netlify can freeze the function once it answers, losing a push still in flight.
  await notified;

  return new Response(
    JSON.stringify({
      success: true,
      responseId,
      message: 'RSVP submitted successfully',
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
};

/**
 * GET - Fetch existing RSVP for pre-fill
 */
export const GET: APIRoute = async ({ request, cookies }) => {
  const authCookie = cookies.get('sargaux_auth');
  if (!authCookie) {
    return jsonError(401, 'Unauthorized');
  }

  const auth = getAuthenticatedGuest(cookies);
  if (!auth) {
    return jsonError(401, 'Invalid session');
  }

  const guestId = auth.notionId;
  if (!guestId) {
    return jsonError(400, 'Notion backend required for RSVPs');
  }

  const bindError = await bindSessionToNotion(auth, guestId);
  if (bindError) return bindError;

  const url = new URL(request.url);
  const event = url.searchParams.get('event');

  if (!event || !['nyc', 'france'].includes(event)) {
    return jsonError(400, 'Invalid event (must be "nyc" or "france")');
  }

  try {
    const party = await getGuestParty(guestId);
    const primaryGuest = party.find((member) => member.id === guestId);
    if (!primaryGuest?.eventInvitations.includes(event as 'nyc' | 'france')) {
      return jsonError(403, 'Forbidden for this event');
    }

    const rsvp = await getLatestRSVPForParty(
      party.map((member) => member.id),
      event as 'nyc' | 'france'
    );

    if (!rsvp) {
      return new Response(JSON.stringify({ rsvp: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ rsvp }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('RSVP fetch error:', error);
    return jsonError(500, 'Failed to fetch RSVP');
  }
};

/**
 * DELETE - Delete an RSVP (testing / admin only).
 * Gated behind FEATURE_GLOBAL_RSVP_DELETE_ENABLED or admin Bearer.
 * Not open in production for casual guest use.
 */
export const DELETE: APIRoute = async ({ request, cookies }) => {
  const deleteAllowed = features.global.rsvpDeleteEnabled || verifyAdminBearer(request);
  if (!deleteAllowed) {
    return jsonError(403, 'RSVP delete is disabled');
  }
  if (features.global.rsvpMaintenance) return rsvpMaintenanceResponse();

  const authCookie = cookies.get('sargaux_auth');
  if (!authCookie) {
    return jsonError(401, 'Unauthorized');
  }

  const auth = getAuthenticatedGuest(cookies);
  if (!auth) {
    return jsonError(401, 'Invalid session');
  }

  const guestId = auth.notionId;
  if (!guestId) {
    return jsonError(400, 'Notion backend required for RSVPs');
  }

  const bindError = await bindSessionToNotion(auth, guestId);
  if (bindError) return bindError;

  const url = new URL(request.url);
  const event = url.searchParams.get('event');

  if (!event || !['nyc', 'france'].includes(event)) {
    return jsonError(400, 'Invalid event (must be "nyc" or "france")');
  }

  // Live invitations — never trust stale cookie eventInvitations
  try {
    const party = await getGuestParty(guestId);
    const primaryGuest = party.find((member) => member.id === guestId);
    if (!primaryGuest?.eventInvitations.includes(event as 'nyc' | 'france')) {
      return jsonError(403, 'Forbidden for this event');
    }
  } catch (error) {
    console.error('Failed to verify invitations for RSVP delete:', error);
    return jsonError(500, 'Failed to verify event access');
  }

  try {
    const deleted = await deleteRSVP(guestId, event as 'nyc' | 'france');

    if (!deleted) {
      return new Response(
        JSON.stringify({ success: false, message: 'No RSVP found to delete' }),
        {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    return new Response(
      JSON.stringify({ success: true, message: 'RSVP deleted successfully' }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  } catch (error) {
    console.error('RSVP deletion error:', error);
    return jsonError(500, 'Failed to delete RSVP');
  }
};
