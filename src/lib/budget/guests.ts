/** What Notion's Guest List formulas work out about one person. */
import type { CountingRules } from './rules';
import type { Assumptions, BudgetInput, DayFacts, EventFacts, GuestFacts, Wedding } from './types';

export type AgeGroup = 'adult' | 'child' | 'baby';
export type FranceRsvp = 'not-invited' | 'accepted' | 'partial' | 'declined' | 'no-response';
export type ThankYouStatus = 'not-needed' | 'sent' | 'to-send';

/** Notion's `RSVP` options that mean "no answer yet". */
export const PENDING_STATUSES: readonly string[] = ['Not Started', 'Maybe', 'Invite Sent', 'Waiting On Response'];

/** Friday and Saturday. A stay of 1.2 nights is spread evenly over the two. */
const HOUSED_NIGHTS = 2;

/** `Is Baby` wins over `Is Child`. Babies are never charged for or given a bed. */
export function ageGroup(guest: Pick<GuestFacts, 'isBaby' | 'isChild'>): AgeGroup {
  if (guest.isBaby) return 'baby';
  return guest.isChild ? 'child' : 'adult';
}

/** The share of a bed this guest is expected to need each night: `Est Night Weight`. */
export function nightWeight(guest: GuestFacts, assumptions: Assumptions): number {
  if (guest.isBaby) return 0;
  return (guest.country === 'FRANCE' ? assumptions.franceNights : assumptions.otherNights) / HOUSED_NIGHTS;
}

export const isInvited = (guest: GuestFacts, wedding: Wedding): boolean =>
  guest.invited[wedding] && !guest.disabled[wedding];

/**
 * Marked `Declined` by hand in Notion with no reply on record for either wedding,
 * such as a "no" by phone. A later reply or reset replaces it.
 */
export const declinedByHand = (guest: Pick<GuestFacts, 'notionRsvpStatus' | 'replies'>): boolean =>
  guest.notionRsvpStatus === 'Declined' && Object.keys(guest.replies).length === 0;

export function isPending(
  guest: Pick<GuestFacts, 'notionRsvpStatus' | 'replies' | 'eventIds'>,
  wedding: Wedding,
  events: ReadonlyMap<string, Pick<EventFacts, 'wedding'>>,
  rule: CountingRules['pending']
): boolean {
  if (rule === 'notion-status') return PENDING_STATUSES.includes(guest.notionRsvpStatus ?? '');
  if (declinedByHand(guest)) return false;
  // Some guests were marked as attending in Notion without a reply being recorded.
  const settled = (one: Wedding) =>
    guest.replies[one] === 'answered' || guest.eventIds.some((id) => events.get(id)?.wedding === one);
  return rule === 'per-wedding' ? !settled(wedding) : !settled('nyc') && !settled('france');
}

/** Notion's `France RSVP`: whether they accepted every core event, some or none. */
export function franceRsvp(
  guest: GuestFacts,
  days: ReadonlyMap<string, DayFacts>,
  events: ReadonlyMap<string, EventFacts>,
  rules: CountingRules
): FranceRsvp {
  if (!isInvited(guest, 'france')) return 'not-invited';
  const attending = guest.eventIds.filter((id) => {
    const event = events.get(id);
    return event?.wedding === 'france' && event.type === 'Core';
  }).length;
  const invited =
    rules.invited === 'listed-on-day'
      ? (guest.notionDayIds ?? []).filter((id) => days.get(id)?.wedding === 'france').length
      : [...events.values()].filter((event) => event.wedding === 'france' && event.type === 'Core').length;
  if (attending > 0) return attending >= invited ? 'accepted' : 'partial';
  if (guest.replies.france === 'answered') return 'declined';
  return rules.pending !== 'notion-status' && declinedByHand(guest) ? 'declined' : 'no-response';
}

/** Gifts with a giver who was invited to New York. */
export const giftsForNyc = (guests: Pick<GuestFacts, 'invited' | 'giftIds'>[]): Set<string> =>
  new Set(guests.filter((guest) => guest.invited.nyc).flatMap((guest) => guest.giftIds));

/** The wedding this person's gifts were for: as marked, or else New York if any of them has a giver invited there. */
export function giftsWereFor(guest: Pick<GuestFacts, 'giftIds' | 'giftFor'>, nycGifts: ReadonlySet<string>): readonly Wedding[] {
  if (guest.giftFor.length > 0) return guest.giftFor;
  if (guest.giftIds.length === 0) return [];
  return [guest.giftIds.some((id) => nycGifts.has(id)) ? 'nyc' : 'france'];
}

/**
 * Who owes whom a thank-you: guests who attended, guests a gift was marked for, and
 * otherwise anyone linked to a gift. An unmarked gift belongs to New York if any of
 * its givers was invited there, and to France if none was.
 *
 * Coming to France counts only from the last France day. A disabled invitation still
 * counts for gifts, because the gift was still given.
 */
export function thankYouStatus(input: BudgetInput, now: Date): Map<string, Record<Wedding, ThankYouStatus>> {
  const events = new Map(input.events.map((event) => [event.id, event]));
  const nycGifts = giftsForNyc(input.guests);
  const lastFranceDay = input.days
    .filter((day) => day.wedding === 'france' && day.date)
    .map((day) => day.date as string)
    .sort()
    .at(-1);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(now);
  const franceIsOver = lastFranceDay !== undefined && today >= lastFranceDay;

  return new Map(
    input.guests.map((guest) => {
      const attended = (wedding: Wedding) => guest.eventIds.some((id) => events.get(id)?.wedding === wedding);
      const gave = giftsWereFor(guest, nycGifts);
      const owes: Record<Wedding, boolean> = {
        nyc: attended('nyc') || gave.includes('nyc'),
        france: (attended('france') && franceIsOver) || gave.includes('france'),
      };
      const status = (wedding: Wedding): ThankYouStatus =>
        !owes[wedding] ? 'not-needed' : guest.thankYouSent[wedding] ? 'sent' : 'to-send';
      return [guest.id, { nyc: status('nyc'), france: status('france') }];
    })
  );
}
