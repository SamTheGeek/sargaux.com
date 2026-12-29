/** Guests as the read tools show them. 🤖 test guests never appear anywhere. */
import { asc, inArray, isNull } from 'drizzle-orm';
import { getDb, type Tx } from '../../db/client';
import { events, guests, rsvpAnswers } from '../../db/schema';
import {
  BudgetError, countGuests, countHeads, DEFAULT_ASSUMPTIONS, isInvited, isPending, parseAssumptions, PER_WEDDING_RULES,
  type GuestFacts, type Headcounts,
} from '../budget';
import { loadFacts, type BudgetFacts } from '../budget/load';
import { normalize } from '../normalize';
import type { GuestRow } from '../store/changes';
import type { Wedding } from '../store/contract';
import { disabledWeddings, fullName, WEDDINGS } from '../store/snapshot';
import { isTestGuest } from '../test-guests';

export type ReplyStatus = 'not invited' | 'invitation withdrawn' | 'awaiting reply' | 'attending' | 'declined';
type AnswerRow = typeof rsvpAnswers.$inferSelect;

export interface Person {
  row: GuestRow;
  facts: GuestFacts;
  name: string;
  status: Record<Wedding, ReplyStatus>;
  answers: Partial<Record<Wedding, AnswerRow>>;
}

export interface People {
  all: Person[];
  /** The ones who count: no staff. */
  guests: Person[];
  events: (typeof events.$inferSelect)[];
  input: BudgetFacts;
}

/** One read-only transaction, so every number in an answer is from the same moment. */
export const reading = <T>(work: (tx: Tx) => Promise<T>): Promise<T> =>
  getDb().transaction(work, { isolationLevel: 'repeatable read', accessMode: 'read only' });

const isTest = (row: GuestRow): boolean => {
  const name = fullName(row);
  return row.isTest || isTestGuest({ name, normalizedName: normalize(name) });
};

/** The same rules as the budget, so "awaiting" here is "not answered yet" there. */
export async function loadPeople(tx: Tx): Promise<People> {
  const input = await loadFacts(tx);
  const rows = await tx.select().from(guests).where(isNull(guests.removedAt)).orderBy(asc(guests.lastName), asc(guests.firstName), asc(guests.id));
  const answerRows = await tx.select().from(rsvpAnswers);
  const eventRows = await tx.select().from(events).where(isNull(events.removedAt)).orderBy(asc(events.wedding), asc(events.date), asc(events.id));
  const answers = Map.groupBy(answerRows, (row) => row.guestId);
  const factsById = new Map(input.guests.map((guest) => [guest.id, guest]));
  const eventFacts = new Map(input.events.map((event) => [event.id, event]));

  const all = rows.filter((row) => !isTest(row)).map((row): Person => {
    const facts = factsById.get(row.id)!;
    const own = Object.fromEntries((answers.get(row.id) ?? []).map((answer) => [answer.wedding, answer])) as Person['answers'];
    const statusFor = (wedding: Wedding): ReplyStatus => {
      if (!facts.invited[wedding]) return 'not invited';
      if (disabledWeddings(row).includes(wedding)) return 'invitation withdrawn';
      if (isPending(facts, wedding, eventFacts, PER_WEDDING_RULES.pending)) return 'awaiting reply';
      const coming = own[wedding]?.attending === true || facts.eventIds.some((id) => eventFacts.get(id)?.wedding === wedding);
      return coming ? 'attending' : 'declined';
    };
    return { row, facts, name: fullName(row), answers: own, status: { nyc: statusFor('nyc'), france: statusFor('france') } };
  });
  return { all, guests: all.filter((person) => !person.row.isStaff), events: eventRows, input };
}

/** Counts never need the budget's settings. Estimates do: with `problem` set, ignore them. */
export function headcounts({ assumptionRows, ...facts }: BudgetFacts): { counts: Headcounts; problem?: string } {
  const count = (assumptions: Parameters<typeof countGuests>[0]['assumptions']) => countGuests({ ...facts, assumptions }, PER_WEDDING_RULES);
  try {
    return { counts: count(parseAssumptions(assumptionRows)) };
  } catch (error) {
    if (!(error instanceof BudgetError)) throw error;
    return { counts: count(DEFAULT_ASSUMPTIONS), problem: error.message };
  }
}

export const headsOf = (people: Person[]) => ({ people: people.length, ...countHeads(people.map((person) => person.facts)) });
export const invitedTo = (person: Person, wedding: Wedding): boolean => isInvited(person.facts, wedding);

/** One line about someone, without contact details. */
export function brief({ row, name, status }: Person) {
  return {
    id: row.id,
    name,
    householdId: row.householdId,
    rsvp: status,
    ...(row.isStaff && { staff: 'Working the wedding. Never counted or awaiting a reply.' }),
    ...(row.isPlusOne && { plusOne: true }),
    ...(row.isBaby ? { baby: true } : row.isChild ? { child: true } : {}),
    ...(row.groups.length > 0 && { groups: row.groups }),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const contactOf = ({ row }: Person) => ({
  email: row.email,
  mailingAddress: row.mailingAddress,
  apartment: row.apartment,
  country: row.country,
});

/** Everything recorded about one person. What they typed themselves is kept apart. */
export function detail(person: Person, eventRows: People['events']) {
  const { row, facts, answers } = person;
  return {
    ...brief(person),
    country: row.country,
    answers: WEDDINGS.filter((wedding) => answers[wedding]).map((wedding) => ({
      wedding,
      attending: answers[wedding]!.attending,
      answeredAt: answers[wedding]!.answeredAt.toISOString(),
      events: eventRows.filter((event) => event.wedding === wedding && facts.eventIds.includes(event.id)).map((event) => event.name),
      ...(wedding === 'france' && { stayingFriday: facts.stayingFriday, stayingSaturday: facts.stayingSaturday }),
    })),
    mail: { nyc: row.mailStatusNyc, france: row.mailStatusFrance },
    thankYouSent: { nyc: row.thankYouSentNyc, france: row.thankYouSentFrance },
    giftFor: row.giftFor,
    roomPaid: row.roomPaid,
    roomPaidOn: row.roomPaidOn,
    car: row.car,
    invitationTitle: row.invitationTitle,
    alsoKnownAs: row.aka,
    envelopeNames: row.envelopeNames,
    notes: row.notes,
    guestWrote: { dietary: row.dietary },
  };
}

export async function namesOf(tx: Tx, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  const rows = unique.length ? await tx.select().from(guests).where(inArray(guests.id, unique)) : [];
  return new Map(rows.filter((row) => !isTest(row)).map((row) => [row.id, fullName(row)]));
}
