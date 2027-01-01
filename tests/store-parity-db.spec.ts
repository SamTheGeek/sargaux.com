/**
 * The same guests, the same calls, both backends: the real `notion.ts` against a
 * pretend Notion, and the Postgres store against a real database.
 */
import { eq, sql } from 'drizzle-orm';
import type { Database } from '../src/db/client';
import { guests, rsvpAnswers } from '../src/db/schema';
import * as notion from '../src/lib/notion';
import { memberAttendedResponse } from '../src/lib/rsvp-attendance';
import * as postgres from '../src/lib/store/postgres';
import type { GuestRecord, RSVPResponse, RSVPSubmission } from '../src/types';
import { expect, test as base } from './helpers-db';
import { pretendNotion, richText } from './helpers-notion';
import { addEvents, addHousehold, reply, type NewGuest } from './helpers-store';

const HOUSEHOLDS: NewGuest[][] = [
  [
    { firstName: 'Marie-Claire', lastName: 'Le Tellier', email: 'mc@example.com', country: 'FRANCE' },
    { firstName: 'Robin', lastName: 'Le Tellier', aka: ['Bobbin'], country: 'FRANCE', mailStatusFrance: 'Mailed' },
    { firstName: 'Marie-Claire Le Tellier +1', isPlusOne: true, invitationTitle: 'Marie-Claire Le Tellier +1' },
  ],
  [{ firstName: 'Théo', lastName: 'Marchetti', invitedFrance: false, invitationTitle: 'Theodore Marchetti', country: 'USA' }],
  [
    { firstName: 'Ines', lastName: 'Okafor', invitedNyc: false },
    { firstName: 'Ines', lastName: 'Okafor', invitedNyc: false, isBaby: true },
  ],
  [{ firstName: 'Noor', lastName: 'Haddad', invitedNyc: false, invitedFrance: false }],
];

async function copyToNotion(db: Database, pretend: ReturnType<typeof pretendNotion>) {
  const { events, guests: people, homes } = await db.transaction(async (tx) => ({
    events: await tx.query.events.findMany(),
    guests: await tx.query.guests.findMany(),
    homes: await tx.query.households.findMany(),
  }));
  for (const event of events) {
    pretend.add('event-catalog', {
      'Event Name': { title: [{ text: { content: event.name } }] },
      Wedding: { select: { name: event.wedding === 'nyc' ? 'New York' : 'France' } },
      'Event Type': { select: { name: event.type } },
      'Event Date': { date: { start: event.date } },
      'Start Time': richText(event.startTime),
      'Event Name FR': richText(event.nameFr),
      'Show on Website': { checkbox: event.showOnWebsite },
    }, event.id);
  }
  for (const person of people) {
    pretend.add('guest-list', {
      'Name of Guest': { title: person.invitationTitle ? [{ text: { content: person.invitationTitle } }] : [] },
      'First Name': richText(person.firstName),
      'Last Name': richText(person.lastName),
      'Also Known As': richText(person.aka.join('\n')),
      'Envelope Names': richText(homes.find((home) => home.id === person.householdId)!.envelopeNames.join('\n')),
      'Guest Email': { email: person.email },
      Country: { select: person.country ? { name: person.country } : null },
      '+1': { checkbox: person.isPlusOne },
      'Is Baby': { checkbox: person.isBaby },
      'Event Invitations': {
        multi_select: [...(person.invitedNyc ? ['NYC'] : []), ...(person.invitedFrance ? ['France'] : [])].map((name) => ({ name })),
      },
      'Related Guests': {
        relation: people.filter((other) => other.householdId === person.householdId && other.id !== person.id).map(({ id }) => ({ id })),
      },
      'NYC Invite Sent': { status: { name: person.mailStatusNyc } },
      'France Save the Date Sent': { status: { name: person.mailStatusFrance } },
    }, person.id);
  }
}

interface World {
  pretend: ReturnType<typeof pretendNotion>;
  people: GuestRecord[];
  events: Record<string, string>;
}

const test = base.extend<{ world: World }>({
  world: async ({ db }, use) => {
    const events = await addEvents(db);
    for (const [i, people] of HOUSEHOLDS.entries()) await addHousehold(db, people, '', { envelopeNames: i === 0 ? ['Marie-Claire & Robin Le Tellier'] : [] });
    const pretend = pretendNotion();
    try {
      await copyToNotion(db, pretend);
      await notion.clearGuestCache();
      notion.clearEventCache();
      await use({ pretend, events, people: await postgres.fetchAllGuests() });
    } finally {
      pretend.restore();
    }
  },
});

/** The ID and time of a reply differ by nature, and Notion lists the household in link order. */
const comparable = (rsvp: RSVPResponse | null) =>
  rsvp && { ...rsvp, id: '', submittedAt: '', guestIds: [...(rsvp.guestIds ?? [])].sort() };
/** The bots are recognised by name in both; only Postgres always fills in the flag. */
const person = (guest: GuestRecord | null) => guest && { ...guest, isTestGuest: Boolean(guest.isTestGuest), relatedGuestIds: [...guest.relatedGuestIds].sort() };
const byId = (list: GuestRecord[] | null) => list && list.map(person).sort((a, b) => (a!.id < b!.id ? -1 : 1));

test('guests, households, logins and events read the same', async ({ world: { people } }) => {
  expect(byId(await postgres.fetchAllGuests())).toEqual(byId(await notion.fetchAllGuests()));

  for (const { id } of people) {
    expect(person(await postgres.getGuestByIdUncached(id))).toEqual(person(await notion.getGuestByIdUncached(id)));
    expect((await postgres.getGuestParty(id)).map((guest) => guest.id)).toEqual(
      (await notion.getGuestParty(id)).map((guest) => guest.id)
    );
    expect(await postgres.getGuestEvents(id)).toEqual(await notion.getGuestEvents(id));
  }

  for (const typed of [
    'theo marchetti', 'Theodore Marchetti', 'Robin Le Tellier', 'Bobbin Le Tellier', 'Bobbin', 'MC LeTellier',
    'Marie-Claire & Robin Le Tellier', 'Le Tellier', 'Ines Okafor', 'Noor Haddad', 'Nobody Here', '&',
  ]) {
    expect(byId(await postgres.findGuestsByName(typed)), typed).toEqual(byId(await notion.findGuestsByName(typed)));
    expect(byId(await postgres.findHouseholdByEnvelopeName(typed)), typed).toEqual(
      byId(await notion.findHouseholdByEnvelopeName(typed))
    );
  }
});

test('a series of replies leaves both with the same answers, calendars and guest details', async ({ db, world }) => {
  const { people, events, pretend } = world;
  const [first, partner, plusOne, single] = people;
  const all = [events.Ceremony, events.Brunch];
  const steps: [GuestRecord, RSVPSubmission][] = [
    // A room for those who come, and a name for the plus-one.
    [first, reply('france', [[first, true], [partner, false], [{ ...plusOne, name: 'Sacha Bellerose' }, true]], all, {
      dietary: 'No nuts', message: 'See you there', details: { accommodation: 'yes', stayingFriday: false },
    })],
    // The partner answers later and renames themself; everyone comes.
    [partner, reply('france', [[first, true], [{ ...partner, name: 'Rob Le Tellier' }, true], [{ ...plusOne, name: 'Sacha Bellerose' }, true]], [events.Ceremony], {
      details: { accommodation: 'no' },
    })],
    [first, reply('nyc', [[first, false], [{ ...partner, name: 'Rob Le Tellier' }, false], [{ ...plusOne, name: 'Sacha Bellerose' }, false]])],
    // An old client: names only.
    [single, { event: 'nyc', guestsAttending: [{ name: 'THÉO MARCHETTI', attending: true }], eventsAttending: [events.Dinner] }],
  ];

  for (const [who, submission] of steps) {
    const saved = await postgres.submitRSVP(who.id, submission);
    expect(comparable(saved)).toEqual(comparable(await notion.submitRSVP(who.id, submission)));

    for (const { id } of people) {
      const party = (await postgres.getGuestParty(id)).map((guest) => guest.id);
      for (const wedding of ['nyc', 'france'] as const) {
        const own = await postgres.getLatestRSVPForParty(party, wedding);
        const theirs = await notion.getLatestRSVPForParty(party, wedding);
        expect(comparable(own)).toEqual(comparable(theirs));
      }
      expect(await postgres.getAttendingEvents(id)).toEqual(await notion.getAttendingEvents(id));
      expect(person(await postgres.getGuestById(id))).toEqual(person(await notion.getGuestById(id)));
    }
  }

  // Not two empty answers agreeing with each other.
  expect((await postgres.getAttendingEvents(first.id)).map((event) => event.name)).toEqual(['Ceremony']);
  expect((await postgres.getAttendingEvents(single.id)).map((event) => event.name)).toEqual(['Dinner']);

  const ours = await postgres.fetchAllLatestRSVPs();
  const theirs = await notion.fetchAllLatestRSVPs();
  expect([...ours.keys()].sort()).toEqual([...theirs.keys()].sort());
  for (const guest of await postgres.fetchAllGuests()) {
    const attended = (map: typeof ours) =>
      Object.fromEntries((map.get(guest.id) ?? []).map((rsvp) => [rsvp.event, memberAttendedResponse(rsvp, guest)]));
    expect(attended(ours)).toEqual(attended(theirs));

    const [row] = await db.select().from(guests).where(eq(guests.id, guest.id));
    expect(row.dietary ?? '').toBe(pretend.text(guest.id, 'Dietary Needs'));
    const [france] = await db
      .select()
      .from(rsvpAnswers)
      .where(sql`${rsvpAnswers.guestId} = ${guest.id} and ${rsvpAnswers.wedding} = 'france'`);
    expect([france?.stayingFriday ?? false, france?.stayingSaturday ?? false]).toEqual([
      pretend.page(guest.id).properties['Staying Fri Night']?.checkbox ?? false,
      pretend.page(guest.id).properties['Staying Sat Night']?.checkbox ?? false,
    ]);
  }
});
