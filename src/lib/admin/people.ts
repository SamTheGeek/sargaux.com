/**
 * Guests with their replies, for the admin screens.
 *
 * "Waiting" comes from the budget's own rule, so the two can't disagree about who
 * hasn't answered. Test guests and people working the wedding are never counted,
 * chased or listed as waiting.
 */
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { events, guests, households, rsvpAnswers, rsvpEventChoices, rsvpSubmissions } from '../../db/schema';
import { isPending } from '../budget/guests';
import type { EventFacts } from '../budget/types';
import { normalize } from '../normalize';
import type { GuestRow, HouseholdRow } from '../store/changes';
import type { Wedding } from '../store/contract';
import { fullName, WEDDINGS } from '../store/snapshot';
import { isTestGuest } from '../test-guests';

export type ReplyStatus = 'coming' | 'declined' | 'waiting' | 'withdrawn' | 'not-invited';

export const REPLY_LABEL: Record<ReplyStatus, string> = {
  coming: 'Coming',
  declined: 'Not coming',
  waiting: 'No reply yet',
  withdrawn: 'Invitation withdrawn',
  'not-invited': 'Not invited',
};

export interface PersonReply {
  status: ReplyStatus;
  /** Events they said yes to, removed events left out. */
  eventIds: string[];
  /** Null when no answer is on record, for instance after a reset. */
  answer: typeof rsvpAnswers.$inferSelect | null;
}

export interface Person {
  id: string;
  name: string;
  row: GuestRow;
  household: HouseholdRow;
  isTest: boolean;
  /** Neither a test guest nor working the wedding. */
  counted: boolean;
  replies: Record<Wedding, PersonReply>;
}

const isInvited = (row: GuestRow, wedding: Wedding) => (wedding === 'nyc' ? row.invitedNyc : row.invitedFrance);
const isWithdrawn = (row: GuestRow, wedding: Wedding) =>
  (wedding === 'nyc' ? row.disabledNycAt : row.disabledFranceAt) !== null;

/** Everyone who hasn't been removed, or only one household. */
export async function loadPeople(householdId?: string): Promise<Person[]> {
  return getDb().transaction(
    async (tx) => {
      const rows = await tx
        .select()
        .from(guests)
        .innerJoin(households, eq(households.id, guests.householdId))
        .where(and(isNull(guests.removedAt), householdId ? eq(guests.householdId, householdId) : undefined))
        .orderBy(asc(guests.lastName), asc(guests.firstName), asc(guests.id));
      const ids = rows.map((row) => row.guests.id);
      if (ids.length === 0) return [];
      const eventRows = await tx.select().from(events).where(isNull(events.removedAt));
      const facts = new Map<string, EventFacts>(eventRows.map((event) => [event.id, event]));
      const answers = await tx.select().from(rsvpAnswers).where(inArray(rsvpAnswers.guestId, ids));
      const choices = await tx
        .select({ guestId: rsvpEventChoices.guestId, eventId: rsvpEventChoices.eventId })
        .from(rsvpEventChoices)
        .where(and(inArray(rsvpEventChoices.guestId, ids), eq(rsvpEventChoices.attending, true)));
      const answersOf = Map.groupBy(answers, (answer) => answer.guestId);
      const choicesOf = Map.groupBy(choices, (choice) => choice.guestId);

      return rows.map(({ guests: row, households: household }) => {
        const own = answersOf.get(row.id) ?? [];
        const eventIds = (choicesOf.get(row.id) ?? []).map((choice) => choice.eventId).filter((id) => facts.has(id));
        const replies = Object.fromEntries(own.map((answer) => [answer.wedding, answer.attending === null ? 'reset' : 'answered']));
        const reply = (wedding: Wedding): PersonReply => {
          const answer = own.find((item) => item.wedding === wedding) ?? null;
          const chosen = eventIds.filter((id) => facts.get(id)!.wedding === wedding);
          const status = (): ReplyStatus => {
            if (!isInvited(row, wedding)) return 'not-invited';
            if (isWithdrawn(row, wedding)) return 'withdrawn';
            if (isPending({ notionRsvpStatus: row.notionRsvpStatus, replies, eventIds }, wedding, facts, 'per-wedding')) return 'waiting';
            return answer?.attending || chosen.length > 0 ? 'coming' : 'declined';
          };
          return { status: status(), eventIds: chosen, answer };
        };
        const name = fullName(row) || 'Unnamed guest';
        const isTest = row.isTest || isTestGuest({ name, normalizedName: normalize(name) });
        return {
          id: row.id,
          name,
          row,
          household,
          isTest,
          counted: !isTest && !row.isStaff,
          replies: { nyc: reply('nyc'), france: reply('france') },
        };
      });
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export const isWaiting = (person: Person, wedding: Wedding): boolean =>
  person.counted && person.replies[wedding].status === 'waiting';

/** What to show for one person: staff and test guests are never "waiting". */
export function replyLabel(person: Person, wedding: Wedding): string {
  const { status } = person.replies[wedding];
  return status === 'waiting' && !person.counted ? 'Not counted' : REPLY_LABEL[status];
}

export interface ReplyCounts {
  coming: number;
  declined: number;
  waiting: number;
  /** Of those coming. */
  children: number;
  babies: number;
}

export function countReplies(people: Person[], wedding: Wedding): ReplyCounts {
  const counted = people.filter((person) => person.counted);
  const having = (status: ReplyStatus) => counted.filter((person) => person.replies[wedding].status === status);
  const coming = having('coming');
  return {
    coming: coming.length,
    declined: having('declined').length,
    waiting: having('waiting').length,
    children: coming.filter(({ row }) => row.isChild && !row.isBaby).length,
    babies: coming.filter(({ row }) => row.isBaby).length,
  };
}

/** Anyone with a live invitation to at least one wedding. */
export const invitedWeddings = (person: Person): Wedding[] =>
  WEDDINGS.filter((wedding) => !['not-invited', 'withdrawn'].includes(person.replies[wedding].status));

export type Submission = typeof rsvpSubmissions.$inferSelect;

/** Replies and resets on record for these households, or named by these answers, newest first. */
export async function loadSubmissions(people: Person[]): Promise<Submission[]> {
  if (people.length === 0) return [];
  const answered = people.flatMap((person) => WEDDINGS.flatMap((wedding) => person.replies[wedding].answer?.submissionId ?? []));
  const db = getDb();
  const ofHousehold = await db
    .select()
    .from(rsvpSubmissions)
    .where(inArray(rsvpSubmissions.householdId, [...new Set(people.map((person) => person.household.id))]));
  // After a split, the reply that still counts belongs to the old household.
  const rest = answered.filter((id) => !ofHousehold.some((row) => row.id === id));
  const elsewhere = rest.length ? await db.select().from(rsvpSubmissions).where(inArray(rsvpSubmissions.id, rest)) : [];
  return [...ofHousehold, ...elsewhere].sort((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime());
}
