import { eq } from 'drizzle-orm';
import { auditLog, expenses, guests } from '../src/db/schema';
import * as schema from '../src/db/schema';
import { getTableColumns, is, Table } from 'drizzle-orm';
import type { EditableTable } from '../src/lib/store/contract';
import { StaleChangeError } from '../src/lib/store/errors';
import * as store from '../src/lib/store/postgres';
import { editableColumns, recordStore } from '../src/lib/store/records';
import { expect, test } from './helpers-db';
import { addEvents, addHousehold } from './helpers-store';

const admin = { channel: 'admin' } as const;
const { create, update, updateMany, remove, restore } = recordStore;

test('every editable column exists, and nothing that bypasses a rule is editable', () => {
  const tables: EditableTable[] = [
    'guests', 'households', 'events', 'days', 'budgetCategories', 'expenses', 'vendors', 'payments', 'priceTiers',
    'budgetAssumptions', 'tasks', 'itineraryItems', 'planningPages', 'fileLinks', 'gifts', 'seatingTables', 'seats',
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
