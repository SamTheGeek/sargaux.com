/**
 * Everything the guest site reads, loaded in one go: guests, events and each
 * guest's current answers. It is small (about 300 people), and holding all of it
 * lets every page, login and calendar be served without waking the database.
 * `snapshot-cache.ts` decides how long a copy may be used.
 *
 * `Snapshot` is plain JSON, because it is stored in Netlify Blobs. It leaves out
 * the private `notes` columns, so they can't reach a guest page from here.
 */
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Database } from '../../db/client';
import { budgetAssumptions, events, guests, households, rsvpAnswers, rsvpEventChoices, rsvpSubmissions, siteText } from '../../db/schema';
import type { SavedText } from '../../content/site-text';
import type { EventRecord, GuestRecord, RSVPDetails, RSVPResponse } from '../../types';
import { DEFAULT_ASSUMPTIONS } from '../budget/assumptions';
import { compareEvents } from '../event-order';
import { normalize } from '../normalize';
import { isTestGuest } from '../test-guests';
import type { GuestRow, HouseholdRow } from './changes';
import type { Wedding } from './contract';

export const WEDDINGS: readonly Wedding[] = ['nyc', 'france'];

export interface SnapshotGuest {
  record: GuestRecord;
  householdId: string;
  /** Weddings whose invitation was withdrawn. */
  disabled: Wedding[];
}

interface SnapshotAnswer {
  guestId: string;
  wedding: Wedding;
  attending: boolean;
  submissionId: string;
  /** Null when nothing was ever recorded per event. */
  events: string[] | null;
}

interface SnapshotSubmission {
  id: string;
  submittedAt: string;
  /** Which submission is newest. Not `submittedAt`: an answer given by phone may be entered days later. */
  savedAt: string;
  guestsAttending: string;
  dietary?: string;
  message?: string;
  details?: RSVPDetails;
}

export interface Snapshot {
  guests: SnapshotGuest[];
  /** Only events shown on the website, in order. */
  events: EventRecord[];
  answers: SnapshotAnswer[];
  submissions: SnapshotSubmission[];
  /** What a person pays for a night at the Village, in euros. */
  nightlyRoomPrice: number;
  /** Text edited in /admin, by key. */
  siteText: SavedText;
}

const text = (value: string | null): string | undefined => value?.trim() || undefined;
const list = (values: string[]): string[] | undefined => {
  const kept = values.map((value) => value.trim()).filter(Boolean);
  return kept.length > 0 ? kept : undefined;
};

/** Notion's `Full Name` formula, with the invitation title when both parts are empty. */
export function fullName(row: Pick<GuestRow, 'firstName' | 'lastName' | 'invitationTitle'>): string {
  return [row.firstName, row.lastName].map((part) => part.trim()).filter(Boolean).join(' ') || row.invitationTitle.trim();
}

export function disabledWeddings(row: Pick<GuestRow, 'disabledNycAt' | 'disabledFranceAt'>): Wedding[] {
  return WEDDINGS.filter((wedding) => (wedding === 'nyc' ? row.disabledNycAt : row.disabledFranceAt) !== null);
}

/** Invited to this wedding, and the invitation hasn't been withdrawn. */
export const isInvitedNow = (row: GuestRow, wedding: Wedding): boolean =>
  (wedding === 'nyc' ? row.invitedNyc : row.invitedFrance) && !disabledWeddings(row).includes(wedding);

/** The guest as the site knows them. Null for a row with no name at all, as in Notion. */
export function toGuestRecord(row: GuestRow, householdIds: string[], envelopeNames: string[]): GuestRecord | null {
  const name = fullName(row);
  if (!name) return null;
  const normalizedName = normalize(name);
  const disabled = disabledWeddings(row);
  return {
    id: row.id,
    name,
    normalizedName,
    eventInvitations: WEDDINGS.filter(
      (wedding) => (wedding === 'nyc' ? row.invitedNyc : row.invitedFrance) && !disabled.includes(wedding)
    ),
    country: row.country || null,
    isPlusOne: row.isPlusOne,
    relatedGuestIds: householdIds.filter((id) => id !== row.id),
    email: row.email || undefined,
    isTestGuest: row.isTest || isTestGuest({ name, normalizedName }),
    ...(row.isBaby && { isBaby: true }),
    ...(row.isStaff && { isStaff: true }),
    nycInviteStatus: row.mailStatusNyc,
    franceSaveTheDateStatus: row.mailStatusFrance,
    firstName: text(row.firstName),
    lastName: text(row.lastName),
    envelopeNames: list(envelopeNames),
    aka: list(row.aka),
    invitationTitle: text(row.invitationTitle),
  };
}

export function toSnapshotGuests(rows: GuestRow[], homes: Pick<HouseholdRow, 'id' | 'envelopeNames'>[]): SnapshotGuest[] {
  const members = Map.groupBy(rows, (row) => row.householdId);
  const linesOf = new Map(homes.map((home) => [home.id, home.envelopeNames]));
  return rows.flatMap((row) => {
    const record = toGuestRecord(row, members.get(row.householdId)!.map((member) => member.id), linesOf.get(row.householdId) ?? []);
    return record ? [{ record, householdId: row.householdId, disabled: disabledWeddings(row) }] : [];
  });
}

function toEventRecord(row: typeof events.$inferSelect): EventRecord {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    wedding: row.wedding,
    time: row.time || undefined,
    startTime: row.startTime || undefined,
    duration: row.duration || undefined,
    date: row.date ?? undefined,
    location: row.location || undefined,
    description: row.description || undefined,
    nameFr: row.nameFr || undefined,
    timeFr: row.timeFr || undefined,
    locationFr: row.locationFr || undefined,
    descriptionFr: row.descriptionFr || undefined,
    dayId: row.dayId ?? undefined,
    showOnWebsite: row.showOnWebsite,
  };
}

/** Imports were all saved at once, so for those the time from Notion counts. */
export const savedAt = (row: Pick<typeof rsvpSubmissions.$inferSelect, 'kind' | 'createdAt' | 'submittedAt'>): Date =>
  row.kind === 'import' ? row.submittedAt : row.createdAt;

/** One read-only transaction, so the parts always belong together. */
export async function loadSnapshot(db: Database): Promise<Snapshot> {
  return db.transaction(
    async (tx) => {
      const guestRows = await tx
        .select()
        .from(guests)
        .where(isNull(guests.removedAt))
        .orderBy(asc(guests.createdAt), asc(guests.id));
      const homeRows = await tx.select({ id: households.id, envelopeNames: households.envelopeNames }).from(households);
      const eventRows = await tx
        .select()
        .from(events)
        .where(and(isNull(events.removedAt), eq(events.showOnWebsite, true)))
        .orderBy(asc(events.createdAt), asc(events.id));
      const answerRows = await tx.select().from(rsvpAnswers).where(isNotNull(rsvpAnswers.attending));
      const choiceRows = await tx
        .select({
          guestId: rsvpEventChoices.guestId,
          eventId: rsvpEventChoices.eventId,
          attending: rsvpEventChoices.attending,
          wedding: events.wedding,
        })
        .from(rsvpEventChoices)
        .innerJoin(events, eq(events.id, rsvpEventChoices.eventId))
        .orderBy(asc(events.date), asc(events.id));
      const submissionIds = [...new Set(answerRows.map((row) => row.submissionId))];
      const submissionRows =
        submissionIds.length === 0
          ? []
          : await tx.select().from(rsvpSubmissions).where(inArray(rsvpSubmissions.id, submissionIds));

      const [price] = await tx
        .select({ value: budgetAssumptions.value })
        .from(budgetAssumptions)
        .where(eq(budgetAssumptions.key, 'nightlyRepayment'));

      const textRows = await tx.select({ key: siteText.key, en: siteText.en, fr: siteText.fr, frenchStatus: siteText.frenchStatus }).from(siteText);

      const choices = Map.groupBy(choiceRows, (row) => `${row.guestId}|${row.wedding}`);
      return {
        nightlyRoomPrice: price?.value ?? DEFAULT_ASSUMPTIONS.nightlyRepayment,
        siteText: Object.fromEntries(textRows.map(({ key, ...text }) => [key, text])),
        guests: toSnapshotGuests(guestRows, homeRows),
        events: eventRows.map(toEventRecord).sort(compareEvents),
        answers: answerRows.map((row) => ({
          guestId: row.guestId,
          wedding: row.wedding,
          attending: row.attending === true,
          submissionId: row.submissionId,
          events:
            choices
              .get(`${row.guestId}|${row.wedding}`)
              ?.filter((choice) => choice.attending)
              .map((choice) => choice.eventId) ?? null,
        })),
        submissions: submissionRows.map((row) => ({
          id: row.id,
          submittedAt: row.submittedAt.toISOString(),
          savedAt: savedAt(row).toISOString(),
          guestsAttending: row.guestsAttending,
          dietary: row.dietary || undefined,
          message: row.message || undefined,
          details: Object.keys(row.details).length > 0 ? (row.details as RSVPDetails) : undefined,
        })),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

/** A snapshot with the lookups every reader needs. */
export class SnapshotView {
  private readonly guestsById: Map<string, SnapshotGuest>;
  private readonly households: Map<string, SnapshotGuest[]>;
  private readonly answers: Map<string, SnapshotAnswer>;
  private readonly submissions: Map<string, SnapshotSubmission>;

  constructor(readonly data: Snapshot) {
    this.guestsById = new Map(data.guests.map((guest) => [guest.record.id, guest]));
    this.households = Map.groupBy(data.guests, (guest) => guest.householdId);
    this.answers = new Map(data.answers.map((answer) => [`${answer.guestId}|${answer.wedding}`, answer]));
    this.submissions = new Map(data.submissions.map((submission) => [submission.id, submission]));
  }

  guest(id: string): GuestRecord | null {
    return this.guestsById.get(id)?.record ?? null;
  }

  /**
   * The household: the guest first, then the others, plus-ones last. With a
   * wedding, only those invited to it: a household may be invited to one wedding
   * together and to the other only in part.
   */
  party(guestId: string, wedding?: Wedding): GuestRecord[] {
    const guest = this.guestsById.get(guestId);
    if (!guest) return [];
    return this.households
      .get(guest.householdId)!
      .filter((member) => !wedding || member.record.eventInvitations.includes(wedding))
      .map((member) => member.record)
      .sort((a, b) => {
        if (a.id === guestId) return -1;
        if (b.id === guestId) return 1;
        return Number(a.isPlusOne) - Number(b.isPlusOne);
      });
  }

  /**
   * One response rebuilt from the current answers of these guests. Null when
   * none of them has one, which is what makes the form blank after a reset.
   *
   * `guestIds` lists only those who have answered. After a merge someone may
   * not have, and `memberAttendedResponse` would otherwise read a household
   * status of "Attending" as their answer too.
   */
  response(guestIds: string[], wedding: Wedding): RSVPResponse | null {
    const answered = guestIds.flatMap((id) => {
      const guest = this.guestsById.get(id);
      const answer = this.answers.get(`${id}|${wedding}`);
      return guest && answer && !guest.disabled.includes(wedding) ? [{ guest, answer }] : [];
    });
    if (answered.length === 0) return null;

    const sources = [...new Set(answered.map(({ answer }) => answer.submissionId))]
      .map((id) => this.submissions.get(id)!)
      .sort((a, b) => (a.savedAt === b.savedAt ? (a.id < b.id ? 1 : -1) : a.savedAt < b.savedAt ? 1 : -1));
    const latest = sources[0];
    const attending = answered.filter(({ answer }) => answer.attending);

    // The names as typed, unless they also cover people no longer in this
    // household (a split) or leave some out (a merge).
    const typed = latest.guestsAttending.split(',').filter((name) => name.trim()).length;
    const guestsAttending =
      sources.length === 1 && typed === attending.length
        ? latest.guestsAttending
        : attending.map(({ guest }) => guest.record.name).join(', ');

    const eventLists = attending.flatMap(({ answer }) => (answer.events ? [answer.events] : []));
    return {
      id: latest.id,
      guestId: guestIds[0],
      guestIds: answered.map(({ guest }) => guest.record.id),
      event: wedding,
      submittedAt: latest.submittedAt,
      status:
        attending.length === 0 ? 'Declined' : attending.length === answered.length ? 'Attending' : 'Partial',
      guestsAttending,
      dietary: latest.dietary,
      message: latest.message,
      details: latest.details,
      eventsAttending: attending.length > 0 && eventLists.length === 0 ? undefined : [...new Set(eventLists.flat())],
      attendanceById: Object.fromEntries(answered.map(({ guest, answer }) => [guest.record.id, answer.attending])),
    };
  }

  /**
   * The household's response seen by one guest: `eventsAttending` holds only
   * their own events. After a merge the two halves may have chosen differently,
   * and calendars and attendee lists must not mix them.
   */
  ownResponse(guestId: string, wedding: Wedding): RSVPResponse | null {
    const own = this.response([guestId], wedding);
    if (!own) return null;
    const shared = this.response(this.party(guestId).map((member) => member.id), wedding)!;
    return { ...shared, guestId, eventsAttending: own.eventsAttending };
  }
}
