/** Which thank-yous are owed, and to whom, as households change after a wedding. */
import { eq } from 'drizzle-orm';
import type { Database } from '../src/db/client';
import { auditLog, events, giftGuests, gifts, guests, households } from '../src/db/schema';
import { loadPeople } from '../src/lib/admin/people';
import { loadThanks } from '../src/lib/admin/thanks';
import { loadBudget } from '../src/lib/budget/load';
import { guestActions } from '../src/lib/store/actions';
import * as store from '../src/lib/store/postgres';
import { recordStore } from '../src/lib/store/records';
import { expect, test } from './helpers-db';
import { addHousehold, reply } from './helpers-store';
import { addWorld } from './helpers-world';

process.env.CALENDAR_HMAC_SECRET ??= 'invented-for-tests';
const admin = { channel: 'admin' } as const;
/** Moves made by these tests happen now, so New York is put in the past and France far ahead. */
const NOW = new Date('2026-12-29T17:00:00Z');

async function world(db: Database) {
  const { eventIds } = await addWorld(db);
  await db.update(events).set({ date: '2026-10-11' }).where(eq(events.wedding, 'nyc'));
  const come = async (people: { id: string; firstName?: string; lastName?: string }[]) =>
    store.submitRSVP(people[0].id, reply('nyc', people.map((one) => [one, true] as [typeof one, boolean]), [eventIds.Dinner]));
  const give = async (guestIds: string[], values: Partial<typeof gifts.$inferInsert> = {}) => {
    const [gift] = await db.insert(gifts).values({ name: 'Bowl', ...values }).returning();
    await db.insert(giftGuests).values(guestIds.map((guestId) => ({ giftId: gift.id, guestId })));
    return gift.id;
  };
  const load = async (now = NOW) => loadThanks(await loadPeople(), await loadBudget(db), now);
  const cardOf = async (guestId: string, now = NOW) => (await load(now)).nyc.toSend.find(({ people }) => people.some(({ id }) => id === guestId))!;
  return { come, give, load, cardOf };
}
const trio = [{ firstName: 'Ines', lastName: 'Vale' }, { firstName: 'Jon', lastName: 'Vale' }, { firstName: 'Kit', lastName: 'Vale' }];

test('one card for the household that came, even after a split, an undo or a merge', async ({ db }) => {
  const { come, cardOf } = await world(db);
  const { id, guests: [ines, jon, kit] } = await addHousehold(db, trio, '', { mailingAddress: '1 Rue Inventée', apartment: '4', envelopeNames: ['The Vales'] });
  await come([ines, jon, kit]);
  const everyone = [ines.id, jon.id, kit.id];
  const ids = async () => (await cardOf(kit.id)).people.map((person) => person.id).sort();

  const split = await guestActions.apply({ action: 'household.split', householdId: id, guestIds: [kit.id], label: 'Kit' }, admin);
  expect(await ids()).toEqual(everyone.toSorted());
  const card = await cardOf(kit.id);
  expect(card).toMatchObject({ id, home: { id, address: '1 Rue Inventée, 4' }, elsewhere: ['Kit Vale'] });
  expect(card.people.every(({ came }) => came)).toBe(true);

  await guestActions.undo(split.batchId, admin);
  expect(await ids()).toEqual(everyone.toSorted());
  expect((await cardOf(kit.id)).elsewhere).toEqual([]);

  // Two households that came apart keep a card each when they merge.
  const other = await addHousehold(db, [{ firstName: 'Lou', lastName: 'Zane' }]);
  await come(other.guests);
  await guestActions.apply({ action: 'household.merge', intoHouseholdId: id, householdIds: [other.id] }, admin);
  expect(await ids()).toEqual(everyone.toSorted());
  expect((await cardOf(other.guests[0].id)).people).toHaveLength(1);
});

test('a move before the wedding ended counts, and the last night belongs to the wedding', async ({ db }) => {
  const { come, cardOf } = await world(db);
  const { id, guests: [ines, jon, kit] } = await addHousehold(db, trio);
  await come([ines, jon, kit]);
  // One minute before and after midnight in New York, the night of the wedding. History can't be edited, so it is written here.
  for (const [guest, at] of [[jon, '2026-10-12T03:59:00Z'], [kit, '2026-10-12T04:01:00Z']] as const) {
    const [own] = await db.insert(households).values({ label: guest.firstName }).returning();
    await db.update(guests).set({ householdId: own.id }).where(eq(guests.id, guest.id));
    await db.insert(auditLog).values({ at: new Date(at), channel: 'admin', action: 'household.split', tableName: 'guests', rowKey: guest.id, guestId: guest.id, before: { householdId: id }, after: { householdId: own.id }, batchId: crypto.randomUUID() });
  }
  expect((await cardOf(ines.id)).people.map(({ name }) => name)).toEqual(['Ines Vale', 'Kit Vale']);
  expect((await cardOf(jon.id)).people).toHaveLength(1);
});

test('when everyone has left the household, the card goes where the first of them lives', async ({ db }) => {
  const { come, cardOf } = await world(db);
  const { id, guests: [ines, jon] } = await addHousehold(db, trio.slice(0, 2));
  const other = await addHousehold(db, [{ firstName: 'Lou', lastName: 'Zane' }], '', { mailingAddress: '5 Elm Street' });
  await come([ines, jon]);
  await guestActions.apply({ action: 'household.merge', intoHouseholdId: other.id, householdIds: [id] }, admin);
  expect(await cardOf(ines.id)).toMatchObject({ id, home: { id: other.id }, elsewhere: [] });
});

test('gifts: who gave, who else gave, and the longest waiting first', async ({ db }) => {
  const { come, give, load } = await world(db);
  const vales = await addHousehold(db, trio.slice(0, 2));
  const zane = await addHousehold(db, [{ firstName: 'Lou', lastName: 'Zane', country: 'FRANCE', disabledFranceAt: new Date() }]);
  const dated = await addHousehold(db, [{ firstName: 'Abe', lastName: 'Early' }]);
  const noGift = await addHousehold(db, [{ firstName: 'Bea', lastName: 'Able' }]);
  await come(noGift.guests);
  await give([vales.guests[0].id, zane.guests[0].id], { name: 'Shared vase', receivedDate: '2026-11-20' });
  await give([dated.guests[0].id], { receivedDate: '2026-09-01' });

  const { nyc } = await load();
  const order = nyc.toSend.map(({ people }) => people[0].name);
  // Ada's lamp has no date. It comes from the shared helper.
  expect(order).toEqual(['Abe Early', 'Ines Vale', 'Lou Zane', 'Ada Quill', 'Bea Able']);
  const [, vale, lou] = nyc.toSend;
  expect(vale.gifts).toMatchObject([{ gift: { name: 'Shared vase' }, from: ['Ines Vale'], alsoFrom: ['Lou Zane'] }]);
  // Jon neither came nor gave, so he isn't thanked.
  expect(vale.people.map(({ name, came, gave }) => [name, came, gave])).toEqual([['Ines Vale', false, true]]);
  expect(vale.people[0].france).toBe('no-reply');
  expect(lou).toMatchObject({ inFrench: true, people: [{ france: 'not-invited' }] });
});

test('marking a card thanks everyone on it, and half a card is still to send', async ({ db }) => {
  const { come, load, cardOf } = await world(db);
  const { guests: [ines, jon] } = await addHousehold(db, trio.slice(0, 2));
  await come([ines, jon]);
  const before = await load();
  const mark = (people: { id: string; updatedAt: string }[]) =>
    recordStore.updateEach('guests', people.map(({ id, updatedAt }) => ({ id, values: { thankYouSentNyc: true }, expectedUpdatedAt: new Date(updatedAt) })), admin);
  const card = await cardOf(ines.id);
  await mark(card.people.slice(0, 1));
  expect((await cardOf(ines.id)).people.map(({ thanked }) => thanked)).toEqual([true, false]);
  await mark((await cardOf(ines.id)).people.filter(({ thanked }) => !thanked));
  expect(await cardOf(ines.id)).toBeUndefined();
  expect((await load()).nyc.sent).toBe(before.nyc.sent + 1);
});

test('staff and test guests get no card, and France waits for its last day', async ({ db }) => {
  const { come, load } = await world(db);
  const crew = await addHousehold(db, [{ firstName: 'Fay', lastName: 'Crew', isStaff: true }, { firstName: 'Rob', lastName: 'Bott', isTest: true }]);
  await come(crew.guests);
  const names = (await load()).nyc.toSend.flatMap(({ people }) => people.map(({ name }) => name));
  expect(names).toEqual(['Ada Quill']);
  expect((await load()).france.toSend).toEqual([]);
  expect((await load(new Date('2027-07-01T12:00:00Z'))).france.toSend).toMatchObject([{ happened: true, franceAhead: false, people: [{ name: 'Ada Quill', came: true }] }]);
});
