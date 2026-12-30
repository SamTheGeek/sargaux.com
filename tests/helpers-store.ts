/** Invented guests and events for the store specs. Never a real guest's name. */
import type { Database } from '../src/db/client';
import { events, guests, households } from '../src/db/schema';
import { clearGuestCache } from '../src/lib/store/postgres';
import type { GuestRecord, RSVPSubmission } from '../src/types';

export type NewGuest = Omit<typeof guests.$inferInsert, 'householdId'>;

type NewEvent = typeof events.$inferInsert;

export async function addHousehold(db: Database, people: NewGuest[], label = '', home: Partial<typeof households.$inferInsert> = {}) {
  const [household] = await db.insert(households).values({ label, ...home }).returning();
  const rows = [];
  // One at a time, so the order is known.
  for (const person of people) {
    const [row] = await db
      .insert(guests)
      .values({ invitedNyc: true, invitedFrance: true, ...person, householdId: household.id })
      .returning();
    rows.push(row);
  }
  await clearGuestCache();
  return { id: household.id, guests: rows };
}

export async function addEvents(db: Database) {
  const rows = await db
    .insert(events)
    .values(([
      { wedding: 'france', name: 'Brunch', date: '2027-05-30', startTime: '11:00 AM', type: 'Optional' },
      { wedding: 'france', name: 'Welcome dinner', nameFr: 'Dîner de bienvenue', date: '2027-05-28', startTime: '7:00 PM' },
      { wedding: 'france', name: 'Ceremony', date: '2027-05-29', startTime: '4:00 PM' },
      { wedding: 'nyc', name: 'Dancing', date: '2026-10-11', startTime: '9:00 PM' },
      { wedding: 'nyc', name: 'Dinner', date: '2026-10-11', startTime: '6:00 PM' },
      { wedding: 'nyc', name: 'Cancelled walk', date: '2026-10-10', showOnWebsite: false, type: 'Optional' },
    ] satisfies NewEvent[]).map((event: NewEvent) => ({ showOnWebsite: true, ...event })))
    .returning();
  await clearGuestCache();
  return Object.fromEntries(rows.map((row) => [row.name, row.id])) as Record<string, string>;
}

/** What the form sends: everyone on it, by ID, and one event list. */
export function reply(
  event: 'nyc' | 'france',
  answers: [Pick<GuestRecord, 'id'> & { name?: string; firstName?: string; lastName?: string | null }, boolean][],
  eventsAttending: string[] = [],
  rest: Partial<RSVPSubmission> = {}
): RSVPSubmission {
  return {
    event,
    guestsAttending: answers.map(([guest, attending]) => ({
      guestId: guest.id,
      name: guest.name ?? `${guest.firstName} ${guest.lastName}`.trim(),
      attending,
    })),
    eventsAttending,
    ...rest,
  };
}
