/**
 * The thank-yous to write: one card per household, as it was when the wedding ended.
 *
 * Households split and merge afterwards, but the people who came together get one card.
 * Every move is in the history with the household before it, so nothing extra is stored.
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { auditLog, giftGuests, gifts, guests } from '../../db/schema';
import { giftsForNyc, giftsWereFor, thankYouStatus, type BudgetInput, type GuestFacts } from '../budget';
import { isPlaceholderPlusOne } from '../envelope-line';
import { lastDays } from '../store/over';
import type { Wedding } from '../store/contract';
import { fullName } from '../store/snapshot';
import type { Person } from './people';

export type FrancePlan = 'coming' | 'no-reply' | 'declined' | 'not-invited';

export interface CardPerson {
  id: string;
  name: string;
  /** Null for a plus-one nobody has named. */
  firstName: string | null;
  came: boolean;
  gave: boolean;
  /** Already marked, for instance before the rest of the household. */
  thanked: boolean;
  france: FrancePlan;
  updatedAt: string;
}

export type Gift = typeof gifts.$inferSelect;

export interface CardGift {
  gift: Gift;
  /** Givers on this card. */
  from: string[];
  /** Givers who get a card of their own. */
  alsoFrom: string[];
}

export interface ThanksCard {
  /** The household they came in. */
  id: string;
  wedding: Wedding;
  people: CardPerson[];
  gifts: CardGift[];
  /** False for a gift that arrives before the wedding. */
  happened: boolean;
  /** France is still ahead, so a card can mention it. */
  franceAhead: boolean;
  inFrench: boolean;
  /** Where the card goes now. */
  home: { id: string; lines: string[]; address: string | null };
  /** People on the card who live in another household now. */
  elsewhere: string[];
}

export interface Thanks {
  toSend: ThanksCard[];
  sent: number;
}

/** Who gave each gift. */
export async function giversByGift(): Promise<Map<string, { id: string; name: string }[]>> {
  const rows = await getDb()
    .select({ giftId: giftGuests.giftId, guest: guests })
    .from(giftGuests)
    .innerJoin(guests, eq(guests.id, giftGuests.guestId))
    .where(and(isNull(giftGuests.removedAt), isNull(guests.removedAt)))
    .orderBy(asc(guests.lastName), asc(guests.firstName), asc(guests.id));
  const givers = new Map<string, { id: string; name: string }[]>();
  for (const { giftId, guest } of rows) {
    givers.set(giftId, [...(givers.get(giftId) ?? []), { id: guest.id, name: fullName(guest) }]);
  }
  return givers;
}

/** The household of everyone who has moved since this day ended in New York, from before their first move. */
async function homesBefore(lastDay: string): Promise<Map<string, string>> {
  const moves = await getDb()
    .selectDistinctOn([auditLog.rowKey], { guestId: auditLog.rowKey, home: sql<string>`${auditLog.before}->>'householdId'` })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.tableName, 'guests'),
        sql`${auditLog.before}->>'householdId' is not null`,
        sql`${auditLog.at} >= ((${lastDay}::date + 1)::timestamp at time zone 'America/New_York')`
      )
    )
    .orderBy(asc(auditLog.rowKey), asc(auditLog.id));
  return new Map(moves.map(({ guestId, home }) => [guestId, home]));
}

const FRANCE: Record<Person['replies']['france']['status'], FrancePlan> = {
  coming: 'coming',
  waiting: 'no-reply',
  declined: 'declined',
  withdrawn: 'not-invited',
  'not-invited': 'not-invited',
};

/** A gift's own language decides. Canada doesn't count as French here, unlike on the website. */
export function writeInFrench(languages: (string | null)[], countries: (string | null)[]): boolean {
  const marked = languages.filter(Boolean);
  return marked.length > 0 ? marked.includes('French') : countries.includes('FRANCE');
}

const addressOf = ({ mailingAddress, apartment }: Person['household']): string | null =>
  [mailingAddress, apartment].map((part) => part?.trim()).filter(Boolean).join(', ') || null;

/** Gifts first, the longest waiting first, then gifts with no date, then no gift. The rest stay by surname, as `people` come. */
function inOrder(cards: ThanksCard[]): ThanksCard[] {
  const key = ({ gifts: given }: ThanksCard): string =>
    given.length === 0 ? 'no gift' : (given.flatMap(({ gift }) => gift.receivedDate ?? []).sort()[0] ?? 'a gift');
  // Dates sort before words.
  return cards.toSorted((a, b) => (key(a) === key(b) ? 0 : key(a) < key(b) ? -1 : 1));
}

export async function loadThanks(people: Person[], input: BudgetInput, now = new Date()): Promise<Record<Wedding, Thanks>> {
  const status = thankYouStatus(input, now);
  const facts = new Map<string, GuestFacts>(input.guests.map((guest) => [guest.id, guest]));
  const nycGifts = giftsForNyc(input.guests);
  const givers = await giversByGift();
  const allGifts = await getDb().select().from(gifts).where(isNull(gifts.removedAt)).orderBy(asc(gifts.receivedDate), asc(gifts.name), asc(gifts.id));
  const last = await lastDays(getDb());
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
  const reached = (wedding: Wedding) => last[wedding] !== undefined && last[wedding] <= today;

  const forWedding = async (wedding: Wedding): Promise<Thanks> => {
    const homes = reached(wedding) ? await homesBefore(last[wedding]!) : new Map<string, string>();
    const owed = people.filter((person) => person.counted && (status.get(person.id)?.[wedding] ?? 'not-needed') !== 'not-needed');
    const cards = [...Map.groupBy(owed, (person) => homes.get(person.id) ?? person.household.id)].map(([id, members]): ThanksCard => {
      const names = new Map(members.map((person) => [person.id, person.name]));
      const gave = (person: Person) => giftsWereFor(facts.get(person.id)!, nycGifts).includes(wedding);
      const given = new Set(members.filter(gave).flatMap((person) => facts.get(person.id)!.giftIds));
      const own = allGifts.filter((gift) => given.has(gift.id));
      // The household they came in, while anyone still lives there. Otherwise wherever the first of them went.
      const at = members.find((person) => person.household.id === id) ?? members[0];
      return {
        id,
        wedding,
        happened: reached(wedding),
        franceAhead: !reached('france'),
        people: members.map((person) => ({
          id: person.id,
          name: person.name,
          firstName: isPlaceholderPlusOne(person.row) ? null : person.row.firstName.trim() || null,
          came: reached(wedding) && person.replies[wedding].eventIds.length > 0,
          gave: gave(person) && facts.get(person.id)!.giftIds.length > 0,
          thanked: status.get(person.id)![wedding] === 'sent',
          france: FRANCE[person.replies.france.status],
          updatedAt: person.row.updatedAt.toISOString(),
        })),
        gifts: own.map((gift) => {
          const from = givers.get(gift.id) ?? [];
          return {
            gift,
            from: from.filter((giver) => names.has(giver.id)).map(({ name }) => name),
            alsoFrom: from.filter((giver) => !names.has(giver.id)).map(({ name }) => name),
          };
        }),
        inFrench: writeInFrench(own.map((gift) => gift.thankYouLanguage), members.map((person) => person.row.country)),
        home: { id: at.household.id, lines: at.household.envelopeNames, address: addressOf(at.household) },
        elsewhere: members.filter((person) => person.household.id !== at.household.id).map(({ name }) => name),
      };
    });
    const toSend = cards.filter((card) => card.people.some((person) => !person.thanked));
    return { toSend: inOrder(toSend), sent: cards.length - toSend.length };
  };
  return { nyc: await forWedding('nyc'), france: await forWedding('france') };
}
