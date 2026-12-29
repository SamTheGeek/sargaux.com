/**
 * The tools for people who may only look, such as our parents. Guests, RSVPs, and
 * what rooms in France cost and who has paid. No other money, no gifts, no notes,
 * no messages from guests and no emails.
 *
 * Every answer is built from a list of named fields, never by taking things out of
 * an admin's answer, so a column added later can't show up here by itself. Their
 * database login can't read anything else either: see the `viewer_…` views.
 */
import { asc } from 'drizzle-orm';
import { z } from 'astro/zod';
import { viewerAnswers, viewerEventChoices, viewerEvents, viewerGuests, viewerNights } from '../../db/schema';
import { countHeads, guestRoom, nightPrices, type GuestRoom } from '../budget';
import { toCents } from '../budget/rounding';
import { normalize } from '../normalize';
import type { Wedding } from '../store/contract';
import { InvalidChangeError } from '../store/errors';
import { fullName, WEDDINGS } from '../store/snapshot';
import { isTestGuest } from '../test-guests';
import { id, MAX_CONTACTS, page, paged, search, wedding } from './inputs';
import { reading } from './people';
import { replyStatus, type Reply } from './reply-status';
import { viewerTool, type Tool } from './tool';

interface Person {
  row: typeof viewerGuests.$inferSelect;
  name: string;
  rsvp: Record<Wedding, Reply>;
  answers: Partial<Record<Wedding, typeof viewerAnswers.$inferSelect>>;
  eventIds: string[];
  stayingFriday: boolean;
  stayingSaturday: boolean;
  room: GuestRoom;
}

/** One moment in time, so every number in an answer agrees with the others. */
const load = () =>
  reading(async (tx) => {
    const rows = await tx.select().from(viewerGuests).orderBy(asc(viewerGuests.lastName), asc(viewerGuests.firstName), asc(viewerGuests.id));
    const answersOf = Map.groupBy(await tx.select().from(viewerAnswers), (answer) => answer.guestId);
    const choices = await tx.select().from(viewerEventChoices);
    const choicesOf = Map.groupBy(choices, (choice) => choice.guestId);
    const eventWedding = new Map(choices.map((choice) => [choice.eventId, { wedding: choice.wedding }]));
    const events = await tx.select().from(viewerEvents).orderBy(asc(viewerEvents.wedding), asc(viewerEvents.date), asc(viewerEvents.id));
    const nights = await tx.select().from(viewerNights);
    const price = nights.find((night) => night.price !== null)?.price ?? null;
    const prices = nightPrices({
      days: nights,
      expenses: nights.flatMap((night) =>
        Array.from({ length: night.charges }, () => ({ dayId: night.id, pricingRule: 'Per housed guest' as const, excluded: false }))
      ),
      assumptions: { nightlyRepayment: price ?? 0 },
    });

    const people = rows.flatMap((row): Person[] => {
      const name = fullName(row);
      // The view leaves out the ones marked as tests. Their names are the other sign.
      if (isTestGuest({ name, normalizedName: normalize(name) })) return [];
      const answers = Object.fromEntries((answersOf.get(row.id) ?? []).map((answer) => [answer.wedding, answer])) as Person['answers'];
      const facts = {
        invited: { nyc: row.invitedNyc, france: row.invitedFrance },
        notionRsvpStatus: row.declinedByHand ? 'Declined' : null,
        replies: Object.fromEntries(
          Object.values(answers).map((answer) => [answer.wedding, answer.attending === null ? ('reset' as const) : ('answered' as const)])
        ),
        eventIds: (choicesOf.get(row.id) ?? []).map((choice) => choice.eventId),
      };
      const statusFor = (one: Wedding) => replyStatus(facts, one, eventWedding, answers[one]?.attending === true);
      const rsvp = { nyc: statusFor('nyc'), france: statusFor('france') };
      const nightsOf = {
        stayingFriday: answers.france?.stayingFriday ?? false,
        stayingSaturday: answers.france?.stayingSaturday ?? false,
      };
      const room = guestRoom(
        { ...nightsOf, isBaby: row.isBaby, isStaff: false, roomPaidCents: toCents(row.roomPaid) ?? 0, nightsUnknown: answers.france?.nightsUnknown ?? true },
        prices,
        rsvp.france === 'attending'
      );
      return [{ row, name, rsvp, answers, eventIds: facts.eventIds, ...nightsOf, room }];
    });
    return { people, events, price, prices };
  });

const euros = (cents: number) => cents / 100;
const headsOf = (people: Person[]) => ({ people: people.length, ...countHeads(people.map((person) => person.row)) });

const brief = ({ row, name, rsvp }: Person) => ({
  id: row.id,
  name,
  householdId: row.householdId,
  rsvp,
  ...(row.isPlusOne && { plusOne: true }),
  ...(row.isBaby ? { baby: true } : row.isChild ? { child: true } : {}),
  ...(row.groups.length > 0 && { groups: row.groups }),
});

const contactOf = ({ row }: Person) => ({
  email: row.email,
  mailingAddress: row.mailingAddress,
  apartment: row.apartment,
  country: row.country,
});

/** For every tool that can give contact details. */
function requireFew(people: Person[]): void {
  if (people.length > MAX_CONTACTS) {
    throw new InvalidChangeError(`That is ${people.length} people. Contact details are given for at most ${MAX_CONTACTS}. Choose fewer with find_guests.`);
  }
}

const nights = (person: Person) =>
  person.room.unknown ? 'Not said yet' : { friday: person.stayingFriday, saturday: person.stayingSaturday };

const roomOf = (person: Person) => ({
  owesEuros: euros(person.room.owedCents),
  paidEuros: euros(person.room.paidCents),
  ...(person.row.roomPaidOn && person.room.paidCents > 0 && { paidOn: person.row.roomPaidOn }),
});

const findGuests = viewerTool({
  name: 'find_guests',
  title: 'Find guests',
  description:
    'Use this when you need guests by name, group, household or RSVP status, or need their IDs. Returns names, households and RSVP status for each wedding. Emails and postal addresses are left out unless includeContact is true, which works for at most 25 people chosen by ids or search.',
  input: z.strictObject({
    search: search.optional().describe('Part of a name, an alias or a group'),
    ids: z.array(id).min(1).max(100).optional(),
    wedding: wedding.optional().describe('Only people invited to this wedding'),
    status: z.enum(['attending', 'declined', 'awaiting reply']).optional().describe('Needs wedding'),
    includeContact: z.boolean().default(false),
    ...page,
  }),
  async run(input) {
    if (input.status && !input.wedding) throw new InvalidChangeError('Choose a wedding to search by RSVP status.');
    if (input.includeContact && !input.search && !input.ids) {
      throw new InvalidChangeError('Contact details are only given for people chosen by ids or search.');
    }
    const { people } = await load();
    const words = input.search && normalize(input.search);
    const ids = input.ids && new Set(input.ids.map((one) => one.toLowerCase()));
    const found = people.filter(({ row, name, rsvp }) => {
      if (ids && !ids.has(row.id)) return false;
      if (words && ![name, row.invitationTitle, ...row.aka, ...row.groups].some((text) => normalize(text).includes(words))) return false;
      if (input.wedding && rsvp[input.wedding] === 'not invited') return false;
      return !input.status || rsvp[input.wedding!] === input.status;
    });
    if (input.includeContact) requireFew(found);
    return {
      data: paged(found.map((person) => ({ ...brief(person), ...(input.includeContact && { contact: contactOf(person) }) })), input),
    };
  },
});

const getHousehold = viewerTool({
  name: 'get_household',
  title: 'Open a household',
  description:
    'Use this when you need the details of one household: each person’s answers, the events they are coming to, their nights in France, what their room costs and whether it is paid, and their dietary needs. Emails and postal addresses are left out unless includeContact is true.',
  input: z.strictObject({ householdId: id, includeContact: z.boolean().default(false) }),
  async run({ householdId, includeContact }) {
    const { people, events } = await load();
    const members = people.filter((person) => person.row.householdId === householdId.toLowerCase());
    if (members.length === 0) throw new InvalidChangeError('That household does not exist.');
    if (includeContact) requireFew(members);
    return {
      data: {
        id: members[0].row.householdId,
        members: members.map((person) => ({
          ...brief(person),
          answers: WEDDINGS.filter((one) => person.rsvp[one] === 'attending' || person.rsvp[one] === 'declined').map((one) => ({
            wedding: one,
            attending: person.rsvp[one] === 'attending',
            answeredAt: person.answers[one]?.answeredAt.toISOString() ?? null,
            events: events.filter((event) => event.wedding === one && person.eventIds.includes(event.id)).map((event) => event.name),
            ...(one === 'france' && person.rsvp.france === 'attending' && { nights: nights(person) }),
          })),
          ...((person.room.owedCents > 0 || person.room.paidCents > 0) && { room: roomOf(person) }),
          ...(includeContact && { contact: contactOf(person) }),
          guestWrote: { dietary: person.row.dietary },
        })),
      },
    };
  },
});

const rsvpSummary = viewerTool({
  name: 'rsvp_summary',
  title: 'RSVP summary',
  description:
    'Use this when you need the overall numbers of guests for one wedding: invited, attending, declined and awaiting, with adults, children and babies.',
  input: z.strictObject({ wedding }),
  async run({ wedding }) {
    const { people } = await load();
    const where = (status: Reply) => people.filter((person) => person.rsvp[wedding] === status);
    const awaiting = where('awaiting reply');
    const coming = where('attending');
    return {
      data: {
        wedding,
        invited: headsOf(people.filter((person) => person.rsvp[wedding] !== 'not invited')),
        attending: headsOf(coming),
        declined: headsOf(where('declined')),
        awaitingReply: { ...headsOf(awaiting), households: new Set(awaiting.map((person) => person.row.householdId)).size },
        ...(wedding === 'france' && {
          staying: {
            friday: coming.filter((person) => person.stayingFriday).length,
            saturday: coming.filter((person) => person.stayingSaturday).length,
            nightsNotSaidYet: coming.filter((person) => person.room.unknown).length,
          },
        }),
      },
    };
  },
});

const awaitingReply = viewerTool({
  name: 'list_awaiting_reply',
  title: 'Who has not replied',
  description: 'Use this when you need the people who have not answered for one wedding, grouped by household.',
  input: z.strictObject({ wedding, ...page }),
  async run({ wedding, ...range }) {
    const { people } = await load();
    const waiting = people.filter((person) => person.rsvp[wedding] === 'awaiting reply');
    const groups = [...Map.groupBy(waiting, (person) => person.row.householdId)].map(([householdId, members]) => ({
      householdId,
      people: members.map(({ row, name }) => ({ id: row.id, name, ...(row.groups.length > 0 && { groups: row.groups }) })),
    }));
    return { data: { wedding, people: waiting.length, households: paged(groups, range) } };
  },
});

const eventHeadcount = viewerTool({
  name: 'event_headcount',
  title: 'Headcount by event',
  description: 'Use this when you need how many people are coming to each event of a wedding, or its dates and times.',
  input: z.strictObject({ wedding }),
  async run({ wedding }) {
    const { people, events } = await load();
    return {
      data: {
        wedding,
        events: events.filter((event) => event.wedding === wedding).map((event) => ({
          id: event.id,
          name: event.name,
          type: event.type,
          date: event.date,
          time: event.time,
          attending: headsOf(people.filter((person) => person.eventIds.includes(event.id))),
        })),
      },
    };
  },
});

const roomPayments = viewerTool({
  name: 'room_payments',
  title: 'Rooms in France',
  description:
    'Use this when you need what a night at the Village costs in France, who has paid for their room, or who still has to. In euros. Babies are free.',
  input: z.strictObject({
    show: z.enum(['everyone', 'to pay', 'paid', 'nights not said yet']).default('everyone').describe('Which households to list'),
    ...page,
  }),
  async run({ show, ...range }) {
    const { people, price, prices } = await load();
    if (price === null) throw new InvalidChangeError('The price of a night isn’t set yet. Ask Sam or Margaux.');
    const involved = people.filter(({ room }) => room.owedCents > 0 || room.paidCents > 0 || room.unknown);
    const households = [...Map.groupBy(involved, (person) => person.row.householdId)].map(([householdId, members]) => {
      const total = (pick: (room: GuestRoom) => number) => members.reduce((sum, { room }) => sum + pick(room), 0);
      return {
        members,
        left: total((room) => Math.max(0, room.owedCents - room.paidCents)),
        paid: total((room) => room.paidCents),
        unknown: members.some(({ room }) => room.unknown && room.paidCents === 0),
        householdId,
      };
    });
    const kept = households.filter(
      (one) => show === 'everyone' || (show === 'to pay' ? one.left > 0 : show === 'paid' ? one.paid > 0 : one.unknown)
    );
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    return {
      data: {
        currency: 'EUR',
        pricePerPerson: { friday: euros(prices.friday), saturday: euros(prices.saturday) },
        received: euros(sum(households.map((one) => one.paid))),
        stillToPay: euros(sum(households.map((one) => one.left))),
        households: paged(
          kept.map((one) => ({
            householdId: one.householdId,
            leftToPayEuros: euros(one.left),
            people: one.members.map((person) => ({ id: person.row.id, name: person.name, nights: nights(person), ...roomOf(person) })),
          })),
          range
        ),
      },
    };
  },
});

export const VIEWER_TOOLS: Tool[] = [findGuests, getHousehold, rsvpSummary, awaitingReply, eventHeadcount, roomPayments];
