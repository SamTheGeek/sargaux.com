import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../src/db/client';
import * as s from '../src/db/schema';
import { parseRSVPPage } from '../src/lib/notion';
import { memberAttendedResponse } from '../src/lib/rsvp-attendance';
import { applyCopyBack, emptyIdMap, planCopyBack, type IdMap } from '../scripts/lib/copy-back';
import { DATABASES, FakeNotion } from './fake-notion';
import { expect, test } from './helpers-db';

const IMPORTED = new Date('2026-12-01T12:00:00Z');
const CUTOVER = new Date('2026-12-02T18:00:00Z');
const LATER = new Date('2026-12-10T09:30:00Z');

let notion: FakeNotion;
let idMap: IdMap;
test.beforeEach(() => {
  notion = new FakeNotion();
  idMap = emptyIdMap();
});

const plan = (db: Database, options: { onlyTestGuests?: boolean } = {}) =>
  planCopyBack({ db, notion, databases: DATABASES, since: CUTOVER, idMap, ...options });

/** Copies, then checks that a second run has nothing left to do, even without the ID map's help for replies. */
async function copy(db: Database) {
  const planned = await plan(db);
  expect(planned.problems).toEqual([]);
  await applyCopyBack({ plan: planned, notion, databases: DATABASES, idMap, saveIdMap: (map) => (idMap = structuredClone(map)) });
  expect((await plan(db)).changes).toEqual([]);
  idMap.responses = {};
  expect((await plan(db)).changes).toEqual([]);
  return planned;
}

type GuestInput = Partial<typeof s.guests.$inferInsert> & { firstName: string };

/** A household as the importer leaves it. The copy fills in Notion's side. */
async function household(db: Database, members: GuestInput[], at = IMPORTED, address: Partial<typeof s.households.$inferInsert> = {}) {
  const stamps = { createdAt: at, updatedAt: at };
  const [home] = await db.insert(s.households).values({ ...stamps, ...address }).returning();
  return db
    .insert(s.guests)
    .values(members.map((member) => ({ lastName: 'Marlowe', invitedNyc: true, invitedFrance: true, householdId: home.id, ...stamps, ...member })))
    .returning();
}
type Guest = Awaited<ReturnType<typeof household>>[number];

async function reply(db: Database, party: Guest[], coming: Guest[], events: string[], extra: Partial<typeof s.rsvpSubmissions.$inferInsert> = {}) {
  const submittedAt = extra.submittedAt ?? LATER;
  const [submission] = await db
    .insert(s.rsvpSubmissions)
    .values({
      wedding: 'france', householdId: party[0].householdId, kind: 'reply', channel: 'website', submittedByGuestId: party[0].id,
      status: coming.length === 0 ? 'Declined' : coming.length === party.length ? 'Attending' : 'Partial',
      guestsAttending: coming.map((guest) => `${guest.firstName} ${guest.lastName}`).join(', '),
      payload: {}, createdAt: submittedAt, ...extra, submittedAt,
    })
    .returning();
  for (const guest of party) {
    const attending = coming.includes(guest);
    const answer = {
      attending, submissionId: submission.id, answeredAt: submittedAt, updatedAt: submittedAt,
      stayingFriday: attending && submission.details.stayingFriday === true,
    };
    await db
      .insert(s.rsvpAnswers)
      .values({ guestId: guest.id, wedding: submission.wedding, createdAt: submittedAt, ...answer })
      .onConflictDoUpdate({ target: [s.rsvpAnswers.guestId, s.rsvpAnswers.wedding], set: answer });
    for (const eventId of events) {
      const choice = { attending, submissionId: submission.id, updatedAt: submittedAt };
      await db
        .insert(s.rsvpEventChoices)
        .values({ guestId: guest.id, eventId, createdAt: submittedAt, ...choice })
        .onConflictDoUpdate({ target: [s.rsvpEventChoices.guestId, s.rsvpEventChoices.eventId], set: choice });
    }
  }
  return submission;
}

async function franceEvent(db: Database, name: string) {
  const [event] = await db
    .insert(s.events)
    .values({ wedding: 'france', name, showOnWebsite: true, createdAt: IMPORTED, updatedAt: IMPORTED })
    .returning();
  notion.add(DATABASES.events, { 'Event Name': { title: [{ text: { content: name } }] } }, event.id);
  return event.id;
}

/** Puts guests in the fake Notion, linked in a star like many real households. */
function inNotion(...members: Guest[]) {
  members.forEach((guest, index) =>
    notion.add(
      DATABASES.guests,
      {
        'First Name': { rich_text: [{ text: { content: guest.firstName } }] },
        'Last Name': { rich_text: [{ text: { content: guest.lastName } }] },
        'Related Guests': { relation: index ? [{ id: members[0].id }] : [] },
        RSVP: { status: { name: 'Not Started' } },
        'Event Invitations': { multi_select: [{ name: 'NYC' }, { name: 'France' }] },
        'Events Attending': { relation: [{ id: 'left over' }] },
      },
      guest.id
    )
  );
}

const props = (guest: { id: string }) => notion.pages.get(idMap.guests[guest.id] ?? guest.id)!.properties;
const linked = (guest: Guest) => props(guest)['Related Guests'].relation.map((item: { id: string }) => item.id).sort();
const ids = (...guests: Guest[]) => guests.map((guest) => idMap.guests[guest.id] ?? guest.id).sort();

/** What the old site would tell this guest about their France reply, read with its own code. */
function oldSite(guest: Guest) {
  const pageId = idMap.guests[guest.id] ?? guest.id;
  const found = notion
    .siteView(DATABASES.responses)
    .map((page) => parseRSVPPage(page, pageId, 'france')!)
    .filter((rsvp) => rsvp.guestIds.includes(pageId))
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
  if (!found) return null;
  const attending = memberAttendedResponse(found, { id: pageId, normalizedName: '' });
  return { attending, events: attending ? found.eventsAttending : [], dietary: found.dietary, details: found.details, status: found.status };
}

/** What the old site's form shows for a household: it uses only the newest page that names any of them. */
function oldForm(...members: Guest[]) {
  const pages = members.map((guest) => idMap.guests[guest.id] ?? guest.id);
  const found = notion
    .siteView(DATABASES.responses)
    .map((page) => parseRSVPPage(page, pages[0], 'france')!)
    .filter((rsvp) => rsvp.guestIds.some((id) => pages.includes(id)))
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
  return pages.map((id) => memberAttendedResponse(found, { id, normalizedName: '' }));
}

async function reset(db: Database, guest: Guest, submittedAt: Date) {
  const [submission] = await db
    .insert(s.rsvpSubmissions)
    .values({ wedding: 'france', householdId: guest.householdId, kind: 'reset', channel: 'admin', payload: {}, submittedAt })
    .returning();
  await db
    .update(s.rsvpAnswers)
    .set({ attending: null, stayingFriday: false, stayingSaturday: false, submissionId: submission.id })
    .where(and(eq(s.rsvpAnswers.guestId, guest.id), eq(s.rsvpAnswers.wedding, 'france')));
  await db.update(s.rsvpEventChoices).set({ attending: false, submissionId: submission.id }).where(eq(s.rsvpEventChoices.guestId, guest.id));
}

test('a reply sent after the cutover reads the same on the old site', async ({ db }) => {
  const dinner = await franceEvent(db, 'Dinner');
  const [ana, ben, untouched] = [
    ...(await household(db, [{ firstName: 'Ana' }, { firstName: 'Ben' }])),
    ...(await household(db, [{ firstName: 'Zoe' }])),
  ];
  inNotion(ana, ben);
  inNotion(untouched);
  await reply(db, [ana, ben], [ana], [dinner], { dietary: 'No nuts', details: { accommodation: 'yes', stayingFriday: true } });

  const planned = await copy(db);

  expect(planned.changes.some((change) => change.label.includes('Zoe'))).toBe(false);
  expect(oldSite(ana)).toEqual({ attending: true, events: [dinner], dietary: 'No nuts', details: { accommodation: 'yes', stayingFriday: true }, status: 'Partial' });
  expect(oldSite(ben)?.attending).toBe(false);
  expect(props(ana)).toMatchObject({
    RSVP: { status: { name: 'Attending' } },
    'Last RSVP': { date: { start: LATER.toISOString() } },
    'Events Attending': { relation: [{ id: dinner }] },
    'Staying Fri Night': { checkbox: true },
  });
  expect(props(ben)).toMatchObject({ RSVP: { status: { name: 'Declined' } }, 'Events Attending': { relation: [] } });
  expect([linked(ana), linked(ben)]).toEqual([ids(ben), ids(ana)]);
});

test('a reset becomes "not replied" for that guest only', async ({ db }) => {
  const dinner = await franceEvent(db, 'Dinner');
  const [ana, ben] = await household(db, [{ firstName: 'Ana' }, { firstName: 'Ben' }]);
  inNotion(ana, ben);
  await reply(db, [ana, ben], [ana, ben], [dinner]);
  await copy(db);

  await reset(db, ana, new Date('2026-12-11T00:00:00Z'));
  await copy(db);
  expect(oldSite(ana)).toBeNull();
  expect(oldSite(ben)?.attending).toBe(true);
  expect(props(ana)).toMatchObject({ RSVP: { status: { name: 'Not Started' } }, 'Last RSVP': { date: null }, 'Events Attending': { relation: [] } });

  await reset(db, ben, new Date('2026-12-12T00:00:00Z'));
  const planned = await copy(db);
  expect(planned.changes.filter((change) => change.action === 'trash')).toHaveLength(1);
  expect(oldSite(ben)).toBeNull();
});

test('one person answering again by phone leaves the rest of the household as they were', async ({ db }) => {
  const dinner = await franceEvent(db, 'Dinner');
  const [ana, ben, cleo] = await household(db, ['Ana', 'Ben', 'Cleo'].map((firstName) => ({ firstName })));
  inNotion(ana, ben, cleo);
  await reply(db, [ana, ben], [ana, ben], [dinner], { dietary: 'No nuts' });
  await copy(db);
  const phoned = new Date('2026-12-12T00:00:00Z');
  await reply(db, [ana], [ana], [dinner], { submittedAt: phoned, channel: 'admin', dietary: 'No nuts' });

  const planned = await copy(db);
  expect(oldForm(ana, ben)).toEqual([true, true]);
  expect(notion.siteView(DATABASES.responses)).toHaveLength(1);
  expect(planned.warnings.join()).toMatch(/Cleo Marlowe: not replied for France/);
});

test('split, answer differently, merge: links equal the household and every answer survives', async ({ db }) => {
  const [friday, sunday] = [await franceEvent(db, 'Friday'), await franceEvent(db, 'Sunday')];
  const [ana, ben, cleo, dan] = await household(db, ['Ana', 'Ben', 'Cleo', 'Dan'].map((firstName) => ({ firstName })));
  inNotion(ana, ben, cleo, dan);
  await reply(db, [ana, ben, cleo, dan], [ana, ben, cleo, dan], [friday, sunday]);
  await copy(db);

  const oldHousehold = ana.householdId;
  const [newHome] = await db.insert(s.households).values({}).returning();
  for (const child of [cleo, dan]) {
    await db.update(s.guests).set({ householdId: newHome.id }).where(eq(s.guests.id, child.id));
    child.householdId = newHome.id;
  }
  await copy(db);
  expect([ana, ben, cleo, dan].map(linked)).toEqual([ids(ben), ids(ana), ids(dan), ids(cleo)]);
  expect(notion.siteView(DATABASES.responses)).toHaveLength(2);
  expect(oldSite(cleo)).toMatchObject({ attending: true, status: 'Attending' });

  await reply(db, [cleo, dan], [cleo], [sunday], { submittedAt: new Date('2026-12-12T00:00:00Z') });
  await db.update(s.rsvpEventChoices).set({ attending: false }).where(and(eq(s.rsvpEventChoices.guestId, cleo.id), eq(s.rsvpEventChoices.eventId, friday)));
  await copy(db);
  expect(oldSite(ana)?.events?.toSorted()).toEqual([friday, sunday].sort());
  expect(oldSite(cleo)).toMatchObject({ attending: true, events: [sunday], status: 'Partial' });
  expect(oldSite(dan)?.attending).toBe(false);

  await db.update(s.guests).set({ householdId: oldHousehold }).where(eq(s.guests.householdId, newHome.id));
  const merged = await copy(db);
  expect(linked(dan)).toEqual(ids(ana, ben, cleo));
  expect(oldForm(ana, ben, cleo, dan)).toEqual([true, true, true, false]);
  // Notion has one list of events per household, so Sam is told.
  expect(merged.warnings.join()).toContain('chose different France events');
});

test('the audit log alone is enough to find a change, and the household someone left', async ({ db }) => {
  const [ana, ben] = await household(db, [{ firstName: 'Ana' }, { firstName: 'Ben' }]);
  const [other] = await household(db, [{ firstName: 'Cleo' }]);
  inNotion(ana);
  inNotion(ben);
  inNotion(other);
  // Moved without the row's own date changing, as a plain SQL edit would.
  await db.update(s.guests).set({ householdId: other.householdId, updatedAt: IMPORTED }).where(eq(s.guests.id, ben.id));
  expect((await plan(db)).changes).toEqual([]);
  await db.insert(s.auditLog).values({
    channel: 'admin', action: 'household.split', tableName: 'guests', rowKey: ben.id, batchId: randomUUID(),
    before: { householdId: ana.householdId }, after: { householdId: other.householdId },
  });
  expect((await plan(db)).changes.map((change) => change.label).sort()).toEqual(['Ana Marlowe', 'Ben Marlowe', 'Cleo Marlowe']);
});

test('a withdrawn invitation leaves the reply and the invitations, and a removed guest is invited to nothing', async ({ db }) => {
  const [ana, ben, cleo] = await household(db, ['Ana', 'Ben', 'Cleo'].map((firstName) => ({ firstName })));
  inNotion(ana, ben, cleo);
  await reply(db, [ana, ben, cleo], [ana, ben, cleo], []);
  await db.update(s.guests).set({ disabledFranceAt: LATER }).where(eq(s.guests.id, ana.id));
  await db.update(s.guests).set({ removedAt: LATER }).where(eq(s.guests.id, cleo.id));
  await copy(db);

  expect(props(ana)['Event Invitations']).toEqual({ multi_select: [{ name: 'NYC' }] });
  expect(props(cleo)['Event Invitations']).toEqual({ multi_select: [] });
  expect([oldSite(ana), oldSite(cleo)]).toEqual([null, null]);
  expect(oldSite(ben)?.attending).toBe(true);
  expect([linked(ana), linked(cleo)]).toEqual([ids(ben), []]);
});

test('new guests and events get pages, and every link uses the new IDs', async ({ db }) => {
  const [day] = await db.insert(s.days).values({ wedding: 'france', name: 'Saturday', date: '2027-05-29' }).returning();
  const [party] = await db.insert(s.events).values({ wedding: 'france', name: 'Pool party', dayId: day.id, showOnWebsite: true }).returning();
  const [ana, ben] = await household(db, [{ firstName: 'Ana' }, { firstName: 'Ben', isPlusOne: true }], LATER, { mailingAddress: '1 Rue Inventée' });
  await reply(db, [ana, ben], [ana, ben], [party.id]);

  const planned = await copy(db);

  expect(planned.warnings.join()).toContain('map pin');
  expect(Object.keys(idMap.guests).sort()).toEqual([ana.id, ben.id].sort());
  expect(linked(ana)).toEqual([idMap.guests[ben.id]]);
  expect(props(ana)).toMatchObject({
    'Events Attending': { relation: [{ id: idMap.events[party.id] }] },
    'Mailing Address': { place: { address: '1 Rue Inventée' } },
  });
  expect(notion.pages.get(idMap.events[party.id])!.properties.Day).toEqual({ relation: [{ id: idMap.days[day.id] }] });
  expect(oldSite(ben)).toMatchObject({ attending: true, events: [idMap.events[party.id]] });
});

test('a copy cut off at any write finishes on the next run without duplicates', async ({ db }) => {
  const dinner = await franceEvent(db, 'Dinner');
  const guests = await household(db, [{ firstName: 'Ana' }, { firstName: 'Ben' }], LATER);
  await reply(db, guests, guests, [dinner]);

  const start = new Map(notion.pages);
  for (let failAfter = 1; ; failAfter++) {
    notion = new FakeNotion();
    notion.pages = structuredClone(start);
    notion.failAfter = failAfter;
    idMap = emptyIdMap();
    const planned = await plan(db);
    // The worst case: the page was made, but the ID map was never saved.
    const run = applyCopyBack({ plan: planned, notion, databases: DATABASES, idMap: emptyIdMap(), saveIdMap: () => {} });
    const finished = await run.then(() => true, () => false);
    notion.failAfter = Infinity;
    await copy(db);
    expect(notion.siteView(DATABASES.guests)).toHaveLength(2);
    expect(notion.siteView(DATABASES.responses)).toHaveLength(1);
    if (finished) break;
  }
});

test('nothing is written when Notion holds a newer reply or a page has vanished', async ({ db }) => {
  const [ana] = await household(db, [{ firstName: 'Ana' }]);
  const [ben] = await household(db, [{ firstName: 'Ben' }]);
  inNotion(ana);
  await reply(db, [ana], [ana], []);
  await reply(db, [ben], [ben], []);
  notion.add(DATABASES.responses, {
    Guest: { relation: [{ id: ana.id }] },
    Event: { select: { name: 'France' } },
    'Submitted At': { date: { start: '2027-02-01T00:00:00Z' } },
  });

  const planned = await plan(db);
  expect(planned.problems.join('\n')).toMatch(/newer France reply/);
  expect(planned.problems.join('\n')).toMatch(/older than --since/);
  await expect(applyCopyBack({ plan: planned, notion, databases: DATABASES, idMap, saveIdMap: () => {} })).rejects.toThrow(/Nothing was written/);
  expect(notion.writes).toBe(0);
});

test('a rehearsal touches only test guests, and stops if one is linked to a real guest', async ({ db }) => {
  const dinner = await franceEvent(db, 'Dinner');
  const [bot] = await household(db, [{ firstName: 'Robin', isTest: true }]);
  const [real] = await household(db, [{ firstName: 'Ana' }]);
  inNotion(bot);
  inNotion(real);
  await db.update(s.events).set({ time: 'Late' }).where(eq(s.events.id, dinner));
  await reply(db, [bot], [bot], [dinner]);
  await reply(db, [real], [real], [dinner]);

  const planned = await plan(db, { onlyTestGuests: true });
  expect(planned.changes.map((change) => change.label).sort()).toEqual(['Robin Marlowe', 'Robin Marlowe, France']);

  props(real)['Related Guests'] = { relation: [{ id: bot.id }] };
  await expect(plan(db, { onlyTestGuests: true })).rejects.toThrow(/linked to a real guest/);
});
