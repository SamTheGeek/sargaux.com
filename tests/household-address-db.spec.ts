/** One address and one set of envelope lines per household: what splitting, merging and undoing do to them. */
import { asc, eq } from 'drizzle-orm';
import { auditLog, guests, households } from '../src/db/schema';
import { guestActions } from '../src/lib/store/actions';
import type { GuestActionInput, MergeChoices } from '../src/lib/store/contract';
import * as store from '../src/lib/store/postgres';
import { recordStore } from '../src/lib/store/records';
import { expect, test } from './helpers-db';
import { addHousehold } from './helpers-store';
import type { Database } from '../src/db/client';

const admin = { channel: 'admin' } as const;
const { preview, apply, undo } = guestActions;

const quill = (...names: string[]) => names.map((firstName) => ({ firstName, lastName: 'Quill' }));
const HOME = { mailingAddress: '1 Rue Inventée', mailingPlace: { address: '1 Rue Inventée', lat: 1 }, apartment: '4' };
const read = async (db: Database, id: string) => {
  const [{ envelopeNames, mailingAddress, mailingPlace, apartment, removedAt }] = await db.select().from(households).where(eq(households.id, id));
  return { envelopeNames, mailingAddress, mailingPlace, apartment, removed: removedAt !== null };
};
const homeOf = async (db: Database, guestId: string) => (await db.select().from(guests).where(eq(guests.id, guestId)))[0].householdId;
const loginAs = async (name: string) => ((await store.findHouseholdByEnvelopeName(name)) ?? []).map((guest) => guest.name).sort();

test('a split works out both lines, keeps the old ones for login, and is undone whole', async ({ db }) => {
  const home = await addHousehold(db, quill('Ada', 'Bo', 'Kit'), '', { ...HOME, envelopeNames: ['Ada & Bo & Kit Quill'] });
  const [ada, , kit] = home.guests;
  const before = await read(db, home.id);
  const input = { action: 'household.split' as const, householdId: home.id, guestIds: [kit.id] } satisfies GuestActionInput;

  const asked = await preview(input);
  expect(asked.choices).toEqual({ kind: 'split', stayingLine: 'Ada & Bo Quill', leavingLine: 'Kit Quill' });
  expect(asked.warnings.join()).toContain('same mailing address');

  // The code from the preview still fits after the lines were edited.
  const split = await apply({ ...input, leavingLine: ' Dr. Kit  Quill ' }, admin, asked.fingerprint);
  expect(await read(db, home.id)).toEqual({ ...before, envelopeNames: ['Ada & Bo Quill', 'Ada & Bo & Kit Quill'] });
  const fresh = await homeOf(db, kit.id);
  expect(await read(db, fresh)).toEqual({ ...before, envelopeNames: ['Dr. Kit Quill', 'Ada & Bo & Kit Quill'] });
  expect(await loginAs('Ada & Bo & Kit Quill')).toEqual(['Ada Quill', 'Bo Quill', 'Kit Quill']);
  expect(await loginAs('Ada & Bo Quill')).toEqual(['Ada Quill', 'Bo Quill']);

  await undo(split.batchId, admin);
  expect(await read(db, home.id)).toEqual(before);
  expect(await homeOf(db, kit.id)).toBe(await homeOf(db, ada.id));
});

test.describe('a merge', () => {
  const pair = async (db: Database, other: Parameters<typeof addHousehold>[3]) => {
    const one = await addHousehold(db, quill('Ada', 'Bo'), '', { ...HOME, envelopeNames: ['Mr. Bo & Ada Quill'] });
    const two = await addHousehold(db, [{ firstName: 'Kit', lastName: 'Vale' }], 'Kit', other);
    return { one, two, input: { action: 'household.merge' as const, intoHouseholdId: one.id, householdIds: [two.id] } satisfies GuestActionInput };
  };

  test('offers both old lines and a new one, uses the new one, and is undone whole', async ({ db }) => {
    const { one, two, input } = await pair(db, { envelopeNames: ['Kit Vale'] });
    const before = [await read(db, one.id), await read(db, two.id)];
    const asked = await preview(input);
    const newLine = 'Ada Quill & Bo Quill & Kit Vale';
    expect(asked.choices).toEqual({
      kind: 'merge', newLine, addresses: [],
      oldLines: [{ line: 'Mr. Bo & Ada Quill', household: 'Ada Quill, Bo Quill' }, { line: 'Kit Vale', household: 'Kit' }],
    } satisfies MergeChoices);

    const merged = await apply(input, admin, asked.fingerprint);
    expect(await read(db, one.id)).toEqual({ ...before[0], envelopeNames: [newLine, 'Mr. Bo & Ada Quill', 'Kit Vale'] });
    expect(await loginAs('Kit Vale')).toEqual(['Kit Vale']);
    await undo(merged.batchId, admin);
    expect([await read(db, one.id), await read(db, two.id)]).toEqual(before);

    await apply({ ...input, envelopeLine: 'Kit Vale' }, admin, (await preview(input)).fingerprint);
    expect((await read(db, one.id)).envelopeNames).toEqual(['Kit Vale', 'Mr. Bo & Ada Quill']);
  });

  test('takes only a line that was offered', async ({ db }) => {
    const { input } = await pair(db, {});
    await expect(apply({ ...input, envelopeLine: 'Somebody Else' }, admin)).rejects.toThrow(/one of the envelope lines shown/);
  });

  test('two different addresses need an answer, and one is used as it is', async ({ db }) => {
    const { one, two, input } = await pair(db, { mailingAddress: '5 Elm Street' });
    const asked = await preview(input);
    expect((asked.choices as MergeChoices).addresses).toEqual([
      { householdId: one.id, household: 'Ada Quill, Bo Quill', address: '1 Rue Inventée, 4' },
      { householdId: two.id, household: 'Kit', address: '5 Elm Street' },
    ]);
    await expect(apply(input, admin, asked.fingerprint)).rejects.toThrow(/different addresses/);
    await expect(apply({ ...input, addressFrom: crypto.randomUUID() }, admin)).rejects.toThrow(/one of the addresses/);
    expect(await homeOf(db, two.guests[0].id)).toBe(two.id);
    await apply({ ...input, addressFrom: two.id }, admin, asked.fingerprint);
    // The apartment belongs to the address that was not chosen.
    expect(await read(db, one.id)).toMatchObject({ mailingAddress: '5 Elm Street', mailingPlace: null, apartment: null });
  });

  test('an address only the other household has comes along', async ({ db }) => {
    const { one, two } = await pair(db, {});
    const asked = await preview({ action: 'household.merge', intoHouseholdId: two.id, householdIds: [one.id] });
    expect(asked.rows).toContainEqual(expect.objectContaining({ label: 'Mailing address', after: '1 Rue Inventée, 4' }));
    await apply({ action: 'household.merge', intoHouseholdId: two.id, householdIds: [one.id] }, admin);
    expect(await read(db, two.id)).toMatchObject(HOME);
  });
});

test('lines never change by themselves, and never in bulk', async ({ db }) => {
  const one = await addHousehold(db, quill('Ada', 'Bo'), '', { envelopeNames: ['Ada & Bo Quill'] });
  const two = await addHousehold(db, quill('Kit'), '', { envelopeNames: ['Kit Quill'] });
  await recordStore.update('guests', one.guests[0].id, { firstName: 'Adele' }, admin);
  expect((await read(db, one.id)).envelopeNames).toEqual(['Ada & Bo Quill']);
  await expect(recordStore.updateMany('households', [one.id, two.id], { envelopeNames: ['X'] }, admin)).rejects.toThrow(/in bulk/);
});

test('an edit from when each guest had an address can’t be undone; a guest added back then can', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, quill('Ada', 'Bo'));
  const [edit, added] = [crypto.randomUUID(), crypto.randomUUID()];
  const entry = { channel: 'admin', tableName: 'guests' } as const;
  await db.insert(auditLog).values([
    { ...entry, action: 'guests.update', rowKey: ada.id, before: { mailingAddress: null }, after: { mailingAddress: 'Then' }, batchId: edit },
    { ...entry, action: 'guests.create', rowKey: bo.id, before: null, after: { firstName: 'Bo', mailingAddress: 'Then', envelopeNames: ['Bo'] }, batchId: added },
  ]);
  await expect(undo(edit, admin)).rejects.toThrow(/on their household instead/);
  await undo(added, admin);
  const rows = await db.select().from(guests).orderBy(asc(guests.firstName));
  expect(rows.map((row) => row.removedAt !== null)).toEqual([false, true]);
});

test('a check is about one exact address: moving forgets it, a split copies it, undo brings it back', async ({ db }) => {
  const checked = async (id: string) => (await db.select().from(households).where(eq(households.id, id)))[0].addressChecked;
  const home = await addHousehold(db, quill('Ada', 'Kit'), '', HOME);
  await recordStore.update('households', home.id, { addressChecked: 'confirmed' }, admin);
  await recordStore.update('households', home.id, { notes: 'Rings twice' }, { channel: 'claude' });
  expect(await checked(home.id)).toBe('confirmed');

  await apply({ action: 'household.split', householdId: home.id, guestIds: [home.guests[1].id] }, admin, (await preview({ action: 'household.split', householdId: home.id, guestIds: [home.guests[1].id] })).fingerprint);
  expect(await checked(await homeOf(db, home.guests[1].id))).toBe('confirmed');

  for (const values of [{ mailingAddress: '2 Rue Inventée' }, { apartment: '5' }]) {
    const { batchId } = await recordStore.update('households', home.id, values, { channel: 'chatgpt' });
    expect(await checked(home.id)).toBeNull();
    await undo(batchId, { channel: 'chatgpt' });
    expect(await checked(home.id)).toBe('confirmed');
  }

  const other = await addHousehold(db, [{ firstName: 'Bo', lastName: 'Vale' }], '', {});
  const merge = { action: 'household.merge' as const, intoHouseholdId: other.id, householdIds: [home.id] };
  await apply(merge, { channel: 'claude' }, (await preview(merge)).fingerprint);
  expect(await checked(other.id)).toBe('confirmed');
});

test('an assistant can’t vouch for an address, and a country must be a known one', async ({ db }) => {
  const home = await addHousehold(db, quill('Ada'), '', HOME);
  await expect(recordStore.update('households', home.id, { addressChecked: 'confirmed' }, { channel: 'chatgpt' })).rejects.toThrow('Only Sam or Margaux');
  // Nor carry a person's mark over to another address.
  await recordStore.update('households', home.id, { addressChecked: 'confirmed' }, admin);
  await expect(
    recordStore.update('households', home.id, { mailingAddress: '2 Rue Inventée', addressChecked: 'confirmed' }, { channel: 'claude' })
  ).rejects.toThrow('Only Sam or Margaux');
  await expect(recordStore.update('guests', home.guests[0].id, { country: 'United States' }, admin)).rejects.toThrow('"country" must be one of: USA');
});
