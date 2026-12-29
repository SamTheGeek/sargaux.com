import { eq } from 'drizzle-orm';
import { auditLog, expenses, guests } from '../src/db/schema';
import * as schema from '../src/db/schema';
import { getTableColumns, is, Table } from 'drizzle-orm';
import type { EditableTable } from '../src/lib/store/contract';
import { StaleChangeError } from '../src/lib/store/errors';
import * as store from '../src/lib/store/postgres';
import { guestActions } from '../src/lib/store/actions';
import { budgetProblem } from '../src/lib/store/budget-check';
import { ASSUMPTION_KEYS, DEFAULT_ASSUMPTIONS } from '../src/lib/budget/assumptions';
import { editableColumns, recordStore } from '../src/lib/store/records';
import { expect, test } from './helpers-db';
import { addEvents, addHousehold } from './helpers-store';

const admin = { channel: 'admin' } as const;
const { create, update, updateMany, remove, restore } = recordStore;

test('every editable column exists, and nothing that bypasses a rule is editable', () => {
  const tables: EditableTable[] = [
    'guests', 'households', 'events', 'days', 'budgetCategories', 'expenses', 'vendors', 'payments', 'priceTiers',
    'budgetAssumptions', 'siteText', 'planningPages', 'fileLinks', 'gifts', 'seatingTables', 'seats',
  ];
  for (const name of tables) {
    const table = schema[name];
    if (!is(table, Table)) throw new Error(name);
    const real = Object.keys(getTableColumns(table));
    expect(real, name).toEqual(expect.arrayContaining(editableColumns(name)));
    for (const column of ['id', 'key', 'createdAt', 'updatedAt', 'removedAt', 'isTest', 'disabledNycAt', 'disabledFranceAt']) {
      expect(editableColumns(name), name).not.toContain(column);
    }
  }
});

test('names from input never reach the database', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }]);
  for (const table of ['rsvpAnswers', 'adminUsers', 'constructor', '__proto__', 'guests; drop table guests']) {
    await expect(update(table as EditableTable, ada.id, { notes: 'x' }, admin)).rejects.toThrow(/can't be edited/);
  }
  const values = JSON.parse('{"__proto__": 1}') as Record<string, unknown>;
  for (const bad of [{ isTest: true }, { removedAt: null }, { first_name: 'x' }, { 'notes" = 1 --': 'x' }, { toString: 'x' }, values]) {
    await expect(update('guests', ada.id, bad, admin)).rejects.toThrow(/can't be edited/);
  }
  for (const column of ['householdId', 'invitedNyc']) {
    await expect(update('guests', ada.id, { [column]: true }, admin)).rejects.toThrow(/can't be changed here/);
  }
  await expect(update('guests', "x' or true --", { notes: 'x' }, admin)).rejects.toThrow(/doesn't exist/);
  expect(await db.select().from(auditLog)).toHaveLength(0);
});

test('values are checked per column', async ({ db }) => {
  const { id } = await create('expenses', { wedding: 'france', name: 'Tent', unitPrice: 1200.5, dueDate: '2027-05-01' }, admin);
  const refused: [EditableTable, Record<string, unknown>, RegExp][] = [
    ['expenses', { wedding: 'paris' }, /one of: nyc, france/],
    ['expenses', { unitPrice: '12' }, /must be a number/],
    ['expenses', { unitPrice: 1.005 }, /two decimals/],
    ['expenses', { unitPrice: Number.NaN }, /must be a number/],
    ['expenses', { dueDate: '2027-02-30' }, /must be a date/],
    ['expenses', { name: '  ' }, /can't be empty/],
    ['expenses', { notes: 'a\0b' }, /invalid character/],
    ['expenses', { vendorId: crypto.randomUUID() }, /linked row doesn't exist/],
    ['expenses', { excluded: 'yes' }, /true or false/],
  ];
  for (const [table, values, message] of refused) await expect(update(table, id, values, admin)).rejects.toThrow(message);
  await expect(create('fileLinks', { ownerTable: 'expenses', ownerId: id, name: 'Quote', url: 'javascript:alert(1)' }, admin)).rejects.toThrow(/web address/);
  await expect(create('fileLinks', { ownerTable: 'expenses', ownerId: id, name: 'Quote' }, admin)).rejects.toThrow(/path or a link/);
  await expect(create('payments', { title: 'Deposit' }, admin)).rejects.toThrow(/is needed/);
  await expect(create('budgetAssumptions', { label: 'x' }, admin)).rejects.toThrow(/can't be added/);

  await update('expenses', id, { unitPrice: 0.29, dueDate: '' }, admin);
  expect((await db.select().from(expenses))[0]).toMatchObject({ unitPrice: 0.29, dueDate: null });
  const tier = { rule: schema.PRICING_RULES[0], minGuests: 50, amount: 10 };
  await create('priceTiers', tier, admin);
  await expect(create('priceTiers', tier, admin)).rejects.toThrow(/already a row like that/);
});

test('two people editing the same version: the second is told to reload', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }]);
  const results = await Promise.allSettled([
    update('guests', ada.id, { car: 'Blue' }, admin, ada.updatedAt),
    update('guests', ada.id, { car: 'Red' }, admin, ada.updatedAt),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(results.find((result) => result.status === 'rejected')?.reason).toBeInstanceOf(StaleChangeError);
  const [row] = await db.select().from(guests).where(eq(guests.id, ada.id));
  await update('guests', ada.id, { car: 'Green' }, admin, row.updatedAt);
  expect(await db.select().from(auditLog)).toHaveLength(2);
});

test('a renamed guest can still log in with the old name, and names are never changed in bulk', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, [{ firstName: 'Adelaide', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill' }]);
  const { warnings } = await update('guests', ada.id, { firstName: 'Ziggy' }, admin);
  expect(warnings.join()).toContain('Adelaide Quill');
  expect(await store.findHouseholdByEnvelopeName('Adelaide Quill')).toHaveLength(1);
  await expect(updateMany('guests', [ada.id, bo.id], { lastName: 'Same' }, admin)).rejects.toThrow(/in bulk/);

  // All or nothing.
  await expect(updateMany('guests', [ada.id, crypto.randomUUID()], { car: 'Bus' }, admin)).rejects.toThrow(/doesn't exist/);
  await updateMany('guests', [ada.id, bo.id], { country: 'FRANCE' }, admin);
  expect((await store.fetchAllGuests()).map((guest) => guest.country)).toEqual(['FRANCE', 'FRANCE']);
  expect((await db.select().from(guests)).map((row) => row.car)).toEqual([null, null]);
});

test('removing hides, restoring brings back, and neither leaves a broken link', async ({ db }) => {
  const events = await addEvents(db);
  const { id, calendarGuestIds } = await create('guests', { firstName: 'Ada', invitedFrance: true }, admin);
  expect(calendarGuestIds).toEqual([id]);
  const [{ householdId }] = await db.select().from(guests);
  await expect(remove('households', householdId, admin)).rejects.toThrow(/still has people/);
  await remove('guests', id, admin);
  expect(await store.getGuestById(id)).toBeNull();
  await expect(update('guests', id, { car: 'x' }, admin)).rejects.toThrow(/Restore it first/);
  await remove('households', householdId, admin);
  await expect(restore('guests', id, admin)).rejects.toThrow(/has been removed/);
  await restore('households', householdId, admin);
  await restore('guests', id, admin);
  expect((await store.getGuestById(id))?.name).toBe('Ada');

  await store.submitRSVP(id, { event: 'france', guestsAttending: [{ guestId: id, name: 'Ada', attending: true }], eventsAttending: [events.Brunch] });
  // Cancelling an event reaches the calendars of those who were coming.
  expect((await update('events', events.Brunch, { showOnWebsite: false }, admin)).calendarGuestIds).toEqual([id]);
  expect((await update('events', events.Ceremony, { time: 'Late' }, admin)).calendarGuestIds).toEqual([]);
  expect((await store.getEventCatalog('france')).map((event) => event.name)).toEqual(['Welcome dinner', 'Ceremony']);

  const top = await create('planningPages', { title: 'Top' }, admin);
  const inner = await create('planningPages', { title: 'Inner', parentId: top.id }, admin);
  await expect(update('planningPages', top.id, { parentId: inner.id }, admin)).rejects.toThrow(/inside itself/);
});

test('nothing can link dollars to euros, from either side or by undo', async ({ db }) => {
  const add = async (table: EditableTable, values: Record<string, unknown>) => (await create(table, values, admin)).id;
  const paris = await add('vendors', { wedding: 'france', name: 'Tents' });
  const york = await add('vendors', { wedding: 'nyc', name: 'Band' });
  const day = await add('days', { wedding: 'france', name: 'Friday' });
  const tent = await add('expenses', { wedding: 'france', name: 'Tent', vendorId: paris, dayId: day });
  const event = await add('events', { wedding: 'france', name: 'Dinner', dayId: day });
  const mixed = /different weddings/;
  await expect(create('expenses', { wedding: 'nyc', name: 'x', vendorId: paris }, admin)).rejects.toThrow(mixed);
  await expect(create('expenses', { wedding: 'nyc', name: 'x', dayId: day }, admin)).rejects.toThrow(mixed);
  await expect(update('expenses', tent, { vendorId: york }, admin)).rejects.toThrow(mixed);
  await expect(updateMany('expenses', [tent], { wedding: 'nyc' }, admin)).rejects.toThrow(mixed);
  await expect(update('vendors', paris, { wedding: 'nyc' }, admin)).rejects.toThrow(mixed);
  await expect(updateMany('days', [day], { wedding: 'nyc' }, admin)).rejects.toThrow(mixed);
  await expect(create('events', { wedding: 'nyc', name: 'x', dayId: day }, admin)).rejects.toThrow(mixed);

  // Moving everything at once is fine once the links are gone.
  await update('expenses', tent, { wedding: 'nyc', vendorId: null, dayId: null }, admin);
  await update('events', event, { dayId: null }, admin);
  const moved = await update('vendors', paris, { wedding: 'nyc' }, admin);
  await update('expenses', tent, { vendorId: paris }, admin);
  await expect(guestActions.undo(moved.batchId, admin)).rejects.toThrow(mixed);
  await remove('expenses', tent, admin);
  await guestActions.undo(moved.batchId, admin);
  await expect(restore('expenses', tent, admin)).rejects.toThrow(mixed);

  const deposit = await add('payments', { vendorId: paris, title: 'Deposit', amount: 10 });
  await expect(update('payments', deposit, { vendorId: york }, admin)).rejects.toThrow(/change currency/);
  await remove('payments', deposit, admin);
  await expect(update('vendors', paris, { wedding: 'nyc' }, admin)).rejects.toThrow(/change currency/);
});

test('no edit can leave a budget that no longer calculates', async ({ db }) => {
  const settle = () => db.transaction((tx) => budgetProblem(tx));
  const rule = 'Staff tiers (Friday)';
  await db.insert(schema.budgetAssumptions).values(ASSUMPTION_KEYS.map((key) => ({ key, value: DEFAULT_ASSUMPTIONS[key], label: key })));
  const { id: vendorId } = await create('vendors', { wedding: 'france', name: 'Staff' }, admin);
  const { id: dayId } = await create('days', { wedding: 'france', name: 'Friday' }, admin);
  const values = { wedding: 'france', name: 'Waiters', pricingRule: rule, vendorId, dayId };
  await expect(create('expenses', values, admin)).rejects.toThrow(/price_tiers has no rows/);
  const tier = await create('priceTiers', { rule, minGuests: 0, amount: 100 }, admin);
  const { id } = await create('expenses', values, admin);

  await expect(remove('priceTiers', tier.id, admin)).rejects.toThrow(/price_tiers has no rows/);
  await expect(updateMany('priceTiers', [tier.id], { rule: 'Staff tiers (Sunday)' }, admin)).rejects.toThrow(/price_tiers has no rows/);
  await expect(guestActions.undo(tier.batchId, admin)).rejects.toThrow(/price_tiers has no rows/);
  await expect(update('budgetAssumptions', 'turnout', { value: 75 }, admin)).rejects.toThrow(/"turnout" is 75/);
  // Allowed, with a word about what it leaves behind.
  expect((await remove('vendors', vendorId, admin)).warnings).toEqual(['This vendor still has 1 expenses.']);
  expect((await remove('days', dayId, admin)).warnings.join()).toContain('This day still has 1 expenses');
  expect(await settle()).toBeNull();

  // Already broken: it must still be possible to fix it.
  await db.update(schema.budgetAssumptions).set({ value: 9 }).where(eq(schema.budgetAssumptions.key, 'turnout'));
  await update('expenses', id, { name: 'Waiting staff' }, admin);
  await update('budgetAssumptions', 'turnout', { value: 0.5 }, admin);
  expect(await settle()).toBeNull();
});

test('a guest is only one of plus-one, child, baby and staff', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill', isChild: true }]);
  await expect(recordStore.update('guests', ada.id, { isChild: true, isBaby: true }, admin)).rejects.toThrow(/only one of/);
  await recordStore.update('guests', ada.id, { isBaby: true }, admin);
  const [row] = await db.select().from(guests).where(eq(guests.id, ada.id));
  expect([row.isPlusOne, row.isChild, row.isBaby, row.isStaff]).toEqual([false, false, true, false]);
  // However a row is written, the database refuses two.
  await expect(db.update(guests).set({ isStaff: true }).where(eq(guests.id, ada.id))).rejects.toThrow();
});

test('only groups already in use can be chosen while new ones are turned off', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill', groups: ['Neighbors'] }, { firstName: 'Bo', lastName: 'Quill' }]);
  await recordStore.update('guests', bo.id, { groups: ['Neighbors'] }, admin);
  await expect(recordStore.update('guests', ada.id, { groups: ['Neighbors', 'Choir'] }, admin)).rejects.toThrow(/no group called "Choir"/);
});

test('nobody can be invited to a wedding that has taken place', async ({ db }) => {
  await addEvents(db);
  // Cancelled, so its later date doesn't keep the wedding open.
  await db.insert(schema.events).values({ wedding: 'nyc', name: 'Cancelled party', date: '2099-01-01', showOnWebsite: false });
  const values = { firstName: 'Ada', lastName: 'Quill' };
  await expect(recordStore.create('guests', { ...values, invitedNyc: true }, admin)).rejects.toThrow(/New York wedding has taken place/);
  const { id } = await recordStore.create('guests', { ...values, invitedFrance: true }, admin);
  await expect(guestActions.preview({ action: 'guest.enable', guestIds: [id], weddings: ['nyc'] })).rejects.toThrow(/has taken place/);
});

test('several guests can be given different values at once, or none of them', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill' }]);
  const paid = async () => (await db.select().from(guests).orderBy(guests.firstName)).map((row) => [row.roomPaid, row.roomPaidOn]);
  const edits = [
    { id: ada.id, values: { roomPaid: 150, roomPaidOn: '2027-02-01' }, expectedUpdatedAt: ada.updatedAt },
    { id: bo.id, values: { roomPaid: 75, roomPaidOn: '2027-02-01' }, expectedUpdatedAt: new Date(0) },
  ];
  await expect(recordStore.updateEach('guests', edits, admin)).rejects.toThrow(/edited|changed/i);
  expect(await paid()).toEqual([[null, null], [null, null]]);
  const { batchId } = await recordStore.updateEach('guests', edits.map(({ id, values }) => ({ id, values })), admin);
  expect(await paid()).toEqual([[150, '2027-02-01'], [75, '2027-02-01']]);
  // "Not paid" clears the date with it.
  await recordStore.update('guests', bo.id, { roomPaid: null }, admin);
  expect((await paid())[1]).toEqual([null, null]);
  await expect(guestActions.undo(batchId!, admin)).rejects.toThrow(/edited again/);
  await expect(recordStore.updateEach('guests', [{ id: ada.id, values: { lastName: 'Quell' } }], admin)).rejects.toThrow(/one guest at a time/);
});

test('a new nightly room price reaches guests at once, and so does undoing it', async ({ db }) => {
  await db.insert(schema.budgetAssumptions).values(ASSUMPTION_KEYS.map((key) => ({ key, label: key, value: DEFAULT_ASSUMPTIONS[key] })));
  await store.clearGuestCache();
  expect(await store.getNightlyRoomPrice()).toBe(75);
  const { batchId } = await update('budgetAssumptions', 'nightlyRepayment', { value: 82.5 }, admin);
  expect(await store.getNightlyRoomPrice()).toBe(82.5);
  await guestActions.undo(batchId, admin);
  expect(await store.getNightlyRoomPrice()).toBe(75);
});
