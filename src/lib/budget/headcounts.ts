/** Guests per event and per day: the numbers every per-guest price is multiplied by. */
import { ageGroup, isInvited, isPending, nightWeight, type AgeGroup } from './guests';
import { roundProduct, sum } from './rounding';
import type { CountingRules } from './rules';
import type { BudgetInput, DayFacts, GuestFacts } from './types';

/** Adults and children are paid for. Babies are counted but never charged. */
export interface Heads {
  adults: number;
  children: number;
  babies: number;
}

export interface DayHeadcount {
  dayId: string;
  invited: Heads;
  confirmed: Heads;
  pending: Heads;
  /** Confirmed plus pending: everyone who hasn't said no. */
  projected: Heads;
  /** Invited × turnout. Adults and children are rounded separately, as in Notion. */
  estimated: Heads;
  /** Guests sleeping on site that night, `onRecord` being those who said so. Zero on days without beds. */
  housed: { onRecord: number; confirmed: number; projected: number; estimated: number };
}

export interface Headcounts {
  days: Map<string, DayHeadcount>;
  /** Everyone who said yes to each event, optional ones included. */
  events: Map<string, Heads>;
}

export const paidHeads = (heads: Heads): number => heads.adults + heads.children;

const plus = (a: Heads, b: Heads): Heads => ({
  adults: a.adults + b.adults,
  children: a.children + b.children,
  babies: a.babies + b.babies,
});

const HEADS_KEY: Record<AgeGroup, keyof Heads> = { adult: 'adults', child: 'children', baby: 'babies' };

export function countHeads(guests: Iterable<Pick<GuestFacts, 'isBaby' | 'isChild'>>): Heads {
  const heads: Heads = { adults: 0, children: 0, babies: 0 };
  for (const guest of guests) heads[HEADS_KEY[ageGroup(guest)]] += 1;
  return heads;
}

/** Guests say which night they stay as Friday or Saturday, so the day's date decides. */
export function nightOf(day: DayFacts): 'friday' | 'saturday' | null {
  if (day.bedCap === null) return null;
  const weekday = day.date
    ? new Date(`${day.date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
    : day.name.trim();
  if (weekday === 'Friday') return 'friday';
  return weekday === 'Saturday' ? 'saturday' : null;
}

export function countGuests(input: BudgetInput, rules: CountingRules): Headcounts {
  const events = new Map(input.events.map((event) => [event.id, event]));
  const guests = input.guests.filter((guest) => !guest.isStaff && (rules.testGuests === 'count' || !guest.isTest));

  const attendees = new Map<string, GuestFacts[]>(input.events.map((event) => [event.id, []]));
  for (const guest of guests) {
    for (const eventId of guest.eventIds) {
      const event = events.get(eventId);
      if (event && !guest.disabled[event.wedding]) attendees.get(eventId)?.push(guest);
    }
  }

  const isExpected = (guest: GuestFacts, day: DayFacts): boolean => {
    if (guest.disabled[day.wedding]) return false;
    if (rules.invited === 'listed-on-day') return guest.notionDayIds?.includes(day.id) ?? false;
    return isInvited(guest, day.wedding);
  };

  const { assumptions } = input;
  const days = input.days.map((day): DayHeadcount => {
    const { wedding } = day;
    const invited = guests.filter((guest) => isExpected(guest, day));
    const pending = invited.filter((guest) => isPending(guest, wedding, events, rules.pending));
    const attending = input.events
      .filter((event) => event.dayId === day.id && event.type === 'Core')
      .flatMap((event) => attendees.get(event.id) ?? []);
    const invitedHeads = countHeads(invited);
    const confirmed = countHeads(rules.confirmed === 'each-guest-once' ? new Set(attending) : attending);
    const pendingHeads = countHeads(pending);
    const estimate = (count: number) => roundProduct(count * assumptions.turnout);

    const night = nightOf(day);
    const cap = day.bedCap ?? 0;
    const weight = (list: GuestFacts[]) => sum(list.map((guest) => nightWeight(guest, assumptions)));
    const housedNow = night
      ? invited.filter(
          (guest) => !guest.isBaby && (night === 'friday' ? guest.stayingFriday : guest.stayingSaturday)
        ).length
      : 0;
    // More people than beds may already have asked to stay: never project fewer than that.
    const housedWith = (others: GuestFacts[]) =>
      night && rules.housing === 'expected' ? Math.max(housedNow, Math.min(cap, housedNow + roundProduct(weight(others)))) : housedNow;
    const undecided = invited.filter(
      (guest) => guest.nightsUnknown && guest.eventIds.some((id) => events.get(id)?.wedding === wedding)
    );

    return {
      dayId: day.id,
      invited: invitedHeads,
      confirmed,
      pending: pendingHeads,
      projected: plus(confirmed, pendingHeads),
      estimated: {
        adults: estimate(invitedHeads.adults),
        children: estimate(invitedHeads.children),
        babies: estimate(invitedHeads.babies),
      },
      housed: {
        onRecord: housedNow,
        confirmed: housedWith(undecided),
        projected: housedWith([...undecided, ...pending]),
        estimated: night ? Math.min(cap, roundProduct(weight(invited) * assumptions.turnout)) : 0,
      },
    };
  });

  return {
    days: new Map(days.map((day) => [day.dayId, day])),
    events: new Map([...attendees].map(([eventId, list]) => [eventId, countHeads(list)])),
  };
}
