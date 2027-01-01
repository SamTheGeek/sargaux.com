/**
 * Push notifications to Sam's phone through Prowl (https://www.prowl.app/api),
 * one for each RSVP a guest sends. See docs/plans/2026-12-29-prowl-rsvp-notifications.md.
 *
 * PROWL_API_KEY is the on switch: without it nothing is sent. It lives only in
 * Netlify (Production, Functions scope), never in the repository.
 */
import { randomUUID } from 'node:crypto';
import type { RSVPSubmission } from '../types';

const PROWL_ADD_URL = 'https://api.prowl.app/2/add';
/** Per try. The guest is waiting for their RSVP to finish, so keep it short. */
const TIMEOUT_MS = 2_500;
const TRIES = 2;

export interface ProwlNotification {
  /** The headline. */
  event: string;
  description: string;
  /** Opened when the notification is tapped. */
  url: string;
}

export const prowlEnabled = (): boolean => Boolean(process.env.PROWL_API_KEY);

const filled = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';
const list = (names: string[]): string => names.map((name) => name.trim().replace(/\s+/g, ' ')).join(', ');

function roomLine({ event, details }: RSVPSubmission): string | null {
  if (event !== 'france') return null;
  if (details?.accommodation === 'no') return 'Not staying at the Village';
  if (details?.accommodation === 'unsure') return 'Not sure about a room';
  if (details?.accommodation !== 'yes') return null;
  // A night missing next to a room request means yes, as when the reply is saved.
  const nights = [
    details.stayingFriday !== false && 'Friday',
    details.stayingSaturday !== false && 'Saturday',
  ].filter(Boolean);
  return nights.length > 0 ? `Staying ${nights.join(' and ')}` : null;
}

/**
 * `before` is who was coming in the household's last reply, or null for a first reply.
 *
 * It passes through Prowl and Apple and shows on a lock screen, so it says that
 * there is a message or a dietary need but never quotes either.
 */
export function rsvpNotification(
  submission: RSVPSubmission,
  guestId: string,
  before: string[] | null
): ProwlNotification {
  const people = submission.guestsAttending;
  const coming = people.filter((person) => person.attending).map((person) => person.name);
  const notComing = people.filter((person) => !person.attending).map((person) => person.name);

  const wedding = submission.event === 'france' ? 'France' : 'NYC';
  const count =
    coming.length === 0 ? 'not coming' : people.length === 1 ? 'coming' : `${coming.length} of ${people.length} coming`;

  const lines = [
    coming.length > 0 && `Coming: ${list(coming)}`,
    notComing.length > 0 && `Not coming: ${list(notComing)}`,
    coming.length > 0 && roomLine(submission),
    (filled(submission.dietary) || filled(submission.details?.allergens)) && 'Listed dietary needs',
    filled(submission.message) && 'Left a message',
    before && `Before: ${before.length > 0 ? list(before) : 'nobody coming'}`,
  ];

  return {
    event: `${wedding} RSVP${before ? ' changed' : ''}: ${count}`,
    description: lines.filter(Boolean).join('\n'),
    url: `https://sargaux.com/admin/guests/${guestId}`,
  };
}

/**
 * Never throws: the RSVP is already saved, and a Prowl problem must not reach the guest.
 *
 * Logs carry only a status or an error code. Prowl's answer repeats the API key,
 * and the notification holds guests' names, so neither is ever logged.
 */
export async function sendProwl(
  notification: ProwlNotification,
  { fetch: send = fetch, timeoutMs = TIMEOUT_MS }: { fetch?: typeof fetch; timeoutMs?: number } = {}
): Promise<boolean> {
  const apiKey = process.env.PROWL_API_KEY;
  if (!apiKey) return false;

  // New for every notification and shared only by its retry. Prowl drops a
  // repeated key, so reusing one across replies would lose a changed answer.
  const idempotencyKey = randomUUID();
  let problem = '';
  for (let attempt = 0; attempt < TRIES; attempt++) {
    try {
      const response = await send(PROWL_ADD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'idempotency-key': idempotencyKey },
        body: JSON.stringify({ apikeys: [apiKey], application: 'Chez Sargaux', ...notification }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        // Prowl answers 200 even when it refused the key or failed to deliver.
        const answer = (await response.json()) as { notifications?: { status?: string; error?: string }[] };
        const result = answer.notifications?.[0];
        if (result?.status === 'sent') return true;
        if (result?.error === 'server_error') {
          problem = 'server_error';
          continue;
        }
        problem = result?.error === 'invalid_api_key' ? 'invalid_api_key' : 'not sent';
        break;
      }
      problem = `HTTP ${response.status}`;
      if (response.status < 500) break;
    } catch (error) {
      problem = error instanceof Error ? error.name : 'unknown error';
    }
  }
  console.error(`Prowl notification failed (non-fatal): ${problem}`);
  return false;
}
