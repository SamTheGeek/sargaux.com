/**
 * The guest site's data, from Postgres. Gives the same answers as `../notion.ts`
 * for the same data; `tests/store-parity-db.spec.ts` runs both side by side.
 *
 * Reads come from the cached snapshot (see `snapshot-cache.ts`) and usually
 * don't touch the database. Writes never rely on it: they lock and read the
 * rows they change, then clear it.
 */
import type { SavedText } from '../../content/site-text';
import { and, eq } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { guests, households } from '../../db/schema';
import type { EventRecord, GuestRecord, RSVPResponse, RSVPSubmission } from '../../types';
import { matchGuestsFromRecords } from '../auth';
import { envelopeTokens, findMatchingHousehold } from '../envelope-name';
import { memberAttendedResponse } from '../rsvp-attendance';
import { isUuid, lockRow, notRemoved, runBatch } from './changes';
import type { Actor, Wedding } from './contract';
import { HOUSEHOLD_CHANGED_MESSAGE, InvalidChangeError, StaleChangeError } from './errors';
import { toSnapshotGuests, WEDDINGS } from './snapshot';
import { clearSnapshot, getSnapshot } from './snapshot-cache';
import { lockHousehold, lockParty, resetAnswers, submit } from './submit';

export async function fetchAllGuests(): Promise<GuestRecord[]> {
  return (await getSnapshot()).data.guests.map((guest) => guest.record);
}

export const clearGuestCache = (): Promise<void> => clearSnapshot();

export async function getGuestById(guestId: string): Promise<GuestRecord | null> {
  return (await getSnapshot()).guest(guestId);
}

/** Straight from the database, for reads that must see a write just made. */
export async function getGuestByIdUncached(guestId: string): Promise<GuestRecord | null> {
  if (!isUuid(guestId)) return null;
  const db = getDb();
  const household = db.select({ id: guests.householdId }).from(guests).where(eq(guests.id, guestId));
  const rows = await db.select().from(guests).where(and(eq(guests.householdId, household), notRemoved));
  const homes = await db.select({ id: households.id, envelopeNames: households.envelopeNames }).from(households).where(eq(households.id, household));
  return toSnapshotGuests(rows, homes).find((guest) => guest.record.id === guestId)?.record ?? null;
}

// The snapshot is the whole guest list, so a miss is final: mistyped names and
// bots never reach the database.
export async function findGuestsByName(name: string): Promise<GuestRecord[]> {
  return matchGuestsFromRecords(name, await fetchAllGuests());
}

export async function findHouseholdByEnvelopeName(name: string): Promise<GuestRecord[] | null> {
  if (envelopeTokens(name).length === 0) return null;
  const all = await fetchAllGuests();
  const ids = findMatchingHousehold(name, all, (matches) => {
    console.warn(`Envelope-name login is ambiguous: matched ${matches.length} households:`, matches);
  });
  if (!ids) return null;
  const byId = new Map(all.map((guest) => [guest.id, guest]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export async function getGuestParty(guestId: string): Promise<GuestRecord[]> {
  return (await getSnapshot()).party(guestId);
}

/** The people who reply together for one wedding: everyone in the household invited to it. */
export async function getRsvpParty(guestId: string, wedding: Wedding): Promise<GuestRecord[]> {
  return (await getSnapshot()).party(guestId, wedding);
}

async function updateGuest(guestId: string, actor: Actor, action: string, patch: (row: Record<string, unknown>) => Record<string, unknown>) {
  if (!isUuid(guestId)) throw new InvalidChangeError('No such guest.');
  await runBatch(actor, action, async (batch) => {
    // A guest may only change people in their own household. A form can stay open while
    // its household is split, so check once the household is held, as `submitRSVP` does.
    const household = actor.channel === 'website' && actor.guestId ? await lockHousehold(batch.tx, actor.guestId) : null;
    const row = await lockRow(batch.tx, 'guests', guestId);
    if (household && row?.householdId !== household) throw new StaleChangeError(HOUSEHOLD_CHANGED_MESSAGE);
    if (!row || row.removedAt) throw new InvalidChangeError('No such guest.');
    await batch.update('guests', row, patch(row));
  });
}

export async function updateGuestEmail(
  guestId: string,
  email: string | null,
  actor: Actor = { channel: 'website', guestId }
): Promise<void> {
  await updateGuest(guestId, actor, 'guest.update', () => ({ email }));
}

/** After a save-the-date is emailed. Never takes back Mailed or Received. */
export async function markInviteSent(guestId: string, event: Wedding): Promise<void> {
  const column = event === 'nyc' ? 'mailStatusNyc' : 'mailStatusFrance';
  await updateGuest(guestId, { channel: 'script' }, 'guest.invite-sent', (row) =>
    row[column] === 'Received' ? {} : { [column]: 'Mailed' }
  );
}

export async function getEventCatalog(wedding: Wedding): Promise<EventRecord[]> {
  return (await getSnapshot()).data.events.filter((event) => event.wedding === wedding);
}

/** Set at `/admin/housing`. In euros. */
export const getSavedText = async (): Promise<SavedText> => (await getSnapshot()).data.siteText;
export const getNightlyRoomPrice = async (): Promise<number> => (await getSnapshot()).data.nightlyRoomPrice;

export async function getGuestEvents(guestId: string): Promise<EventRecord[]> {
  const snapshot = await getSnapshot();
  const weddings = snapshot.guest(guestId)?.eventInvitations ?? [];
  return snapshot.data.events
    .filter((event) => weddings.includes(event.wedding))
    .sort((a, b) => weddings.indexOf(a.wedding) - weddings.indexOf(b.wedding));
}

export async function getAttendingEvents(guestId: string, justSubmitted?: RSVPResponse): Promise<EventRecord[]> {
  const snapshot = await getSnapshot();
  const guest = snapshot.guest(guestId);
  if (!guest) return [];
  const attending = new Set(
    guest.eventInvitations.flatMap((wedding) => {
      const response = justSubmitted?.event === wedding ? justSubmitted : snapshot.ownResponse(guestId, wedding);
      return response && memberAttendedResponse(response, guest) ? (response.eventsAttending ?? []) : [];
    })
  );
  return (await getGuestEvents(guestId)).filter((event) => attending.has(event.id));
}

/** The next read waits for this, so it sees events edited just before the call. */
export function clearEventCache(): void {
  void clearSnapshot();
}

/** One transaction. Throws StaleChangeError when the household changed since the form was opened. */
export async function submitRSVP(
  guestId: string,
  submission: RSVPSubmission,
  actor: Actor = { channel: 'website', guestId },
  emails?: ReadonlyMap<string, string | null>
): Promise<RSVPResponse> {
  if (!isUuid(guestId)) throw new InvalidChangeError('No such guest.');
  const { value } = await runBatch(actor, 'rsvp.reply', (batch) => submit(batch, guestId, submission, emails));
  return value;
}

export async function getLatestRSVP(guestId: string, event: Wedding): Promise<RSVPResponse | null> {
  return (await getSnapshot()).ownResponse(guestId, event);
}

export async function getLatestRSVPForParty(guestIds: string[], event: Wedding): Promise<RSVPResponse | null> {
  return (await getSnapshot()).response(guestIds, event);
}

export async function fetchAllLatestRSVPs(): Promise<Map<string, RSVPResponse[]>> {
  const snapshot = await getSnapshot();
  const latest = new Map<string, RSVPResponse[]>();
  for (const { record } of snapshot.data.guests) {
    const own = WEDDINGS.flatMap((wedding) => snapshot.ownResponse(record.id, wedding) ?? []);
    if (own.length > 0) latest.set(record.id, own);
  }
  return latest;
}

export async function deleteRSVP(guestId: string, event: Wedding): Promise<boolean> {
  if (!isUuid(guestId)) return false;
  try {
    const { value } = await runBatch({ channel: 'website', guestId }, 'rsvp.reset', async (batch) => {
      const { party } = await lockParty(batch.tx, guestId, event);
      return resetAnswers(batch, party, event);
    });
    return value.length > 0;
  } catch (error) {
    if (error instanceof StaleChangeError) return false;
    throw error;
  }
}
