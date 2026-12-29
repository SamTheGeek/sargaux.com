/**
 * Reads the body of `POST /api/rsvp` into just the fields the form sends.
 * Postgres keeps every request forever, so nothing unknown or oversized gets through.
 * The endpoint still checks the values: whose names these are, which events, and so on.
 */
import type { RSVPSubmission } from '../types';
import { readText } from './admin/http';
import { isStorableText } from './text';

const MAX_BYTES = 64 * 1024;
const FIELDS = ['event', 'dietary', 'message', 'email', 'sendConfirmation', 'details'] as const;

const only = (value: unknown, keys: string[]): unknown =>
  value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key, item]) => keys.includes(key) && item !== undefined))
    : value;

export async function readRsvpBody(request: Request): Promise<{ body: RSVPSubmission } | { error: string }> {
  const text = await readText(request, MAX_BYTES);
  if (text === null) return { error: 'payload too large' };
  let storable = true;
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(text, (key, value) => {
      if (!isStorableText(key) || (typeof value === 'string' && !isStorableText(value))) storable = false;
      return value;
    });
  } catch {
    return { error: 'Invalid JSON' };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Invalid JSON' };
  if (!storable) return { error: 'The text contains a character that cannot be saved.' };

  const body = only(input, [...FIELDS]) as Record<string, unknown>;
  const { guestsAttending, eventsAttending, guestEmails } = input;
  if (!Array.isArray(guestsAttending)) return { error: 'guestsAttending must be an array' };
  if (!Array.isArray(eventsAttending)) return { error: 'eventsAttending must be an array' };
  if (guestsAttending.some((entry) => typeof entry?.attending !== 'boolean')) {
    return { error: 'guestsAttending entries must say whether each guest is attending' };
  }
  body.guestsAttending = guestsAttending.map((entry) => only(entry, ['guestId', 'name', 'attending']));
  body.eventsAttending = [...new Set(eventsAttending)];
  if (Array.isArray(guestEmails)) body.guestEmails = guestEmails.map((entry) => only(entry, ['guestId', 'name', 'email']));
  return { body: body as unknown as RSVPSubmission };
}
