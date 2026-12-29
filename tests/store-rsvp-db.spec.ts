/** What Postgres adds to replying: history, one transaction, resets, disabling. Parity with Notion is in store-parity-db. */
import { asc, eq, sql } from 'drizzle-orm';
import { admins, auditLog, guests, households, rsvpAnswers, rsvpEventChoices, rsvpSubmissions } from '../src/db/schema';
import { guestActions } from '../src/lib/store/actions';
import { InvalidChangeError, StaleChangeError } from '../src/lib/store/errors';
import * as store from '../src/lib/store/postgres';
import { expect, test } from './helpers-db';
import { addEvents, addHousehold, reply } from './helpers-store';

const admin = { channel: 'admin' } as const;

test('a reply keeps the whole request, records every no, and logs each change under one batch', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill', mailStatusFrance: 'Mailed' },
    { firstName: 'Bo', lastName: 'Quill' },
  ]);
  const submission = reply('france', [[ada, true], [bo, false]], [events.Ceremony], {
    dietary: 'Vegan', details: { accommodation: 'yes' },
  });
  await store.submitRSVP(ada.id, submission);
  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, false]], [events.Brunch]));

  const submissions = await db.select().from(rsvpSubmissions).orderBy(asc(rsvpSubmissions.submittedAt));
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toMatchObject({ kind: 'reply', channel: 'website', submittedByGuestId: ada.id, payload: submission });

  const choices = await db.select().from(rsvpEventChoices).where(eq(rsvpEventChoices.guestId, ada.id));
  expect(Object.fromEntries(choices.map((row) => [row.eventId, row.attending]))).toEqual({
    [events.Ceremony]: false, [events.Brunch]: true, [events['Welcome dinner']]: false,
  });
  // Both have their invitation, and the second reply cleared dietary and nights.
  const rows = await db.select().from(guests).orderBy(asc(guests.firstName));
  expect(rows.map((row) => [row.mailStatusFrance, row.dietary])).toEqual([['Received', null], ['Received', null]]);
  expect((await db.select().from(rsvpAnswers)).every((row) => !row.stayingFriday && !row.stayingSaturday)).toBe(true);

  const log = await db.select().from(auditLog).orderBy(asc(auditLog.id));
  expect(new Set(log.map((row) => row.batchId)).size).toBe(2);
  expect(log.find((row) => row.tableName === 'guests' && row.rowKey === ada.id)).toMatchObject({
    channel: 'website', guestId: ada.id,
    before: { mailStatusFrance: 'Mailed', dietary: null }, after: { mailStatusFrance: 'Received', dietary: 'Vegan' },
  });
});

test('a reply that fails part way leaves nothing behind', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }]);
  const events = await addEvents(db);
  // An NYC event on a France reply is refused after the household is locked.
  await expect(store.submitRSVP(ada.id, reply('france', [[ada, true]], [events.Dinner]))).rejects.toThrow();
  expect(await db.select().from(rsvpSubmissions)).toHaveLength(0);
  expect(await db.select().from(auditLog)).toHaveLength(0);
});

test('changed emails are saved with the reply, and not at all when it is refused', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill', email: 'bo@example.com' },
  ]);
  const emails = new Map([[ada.id, 'ada@example.com'], [bo.id, null]]);
  const saved = async () => (await db.select().from(guests).orderBy(asc(guests.firstName))).map((row) => row.email);

  // The form was opened before Bo joined.
  await expect(store.submitRSVP(ada.id, reply('france', [[ada, true]]), undefined, emails)).rejects.toThrow(StaleChangeError);
  expect(await saved()).toEqual([null, 'bo@example.com']);
  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, true]], [events.Brunch]), undefined, emails);
  expect(await saved()).toEqual(['ada@example.com', null]);
});

test('two people replying at the same moment: one whole answer wins, both are kept', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill' },
  ]);
  for (let round = 1; round <= 8; round++) {
    await Promise.all([
      store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, true]], [events.Ceremony], { dietary: 'Ada wrote this' })),
      store.submitRSVP(bo.id, reply('france', [[ada, false], [bo, false]], [], { dietary: 'Bo wrote this' })),
    ]);
    expect(await db.select().from(rsvpSubmissions)).toHaveLength(round * 2);
    const answers = await db.select().from(rsvpAnswers);
    expect(new Set(answers.map((row) => row.submissionId)).size).toBe(1);
    const [winner] = await db.select().from(rsvpSubmissions).where(eq(rsvpSubmissions.id, answers[0].submissionId));
    expect(answers.map((row) => row.attending)).toEqual(Array(2).fill(winner.status === 'Attending'));
    expect((await db.select().from(guests)).map((row) => row.dietary)).toEqual([winner.dietary, winner.dietary]);
  }
});

test('a reply racing a split never answers for someone who has left', async ({ db }) => {
  for (let round = 0; round < 8; round++) {
    const { id, guests: [ada, kit] } = await addHousehold(db, [
      { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Kit', lastName: 'Quill' },
    ]);
    const [sent] = await Promise.allSettled([
      store.submitRSVP(ada.id, reply('france', [[ada, true], [kit, true]])),
      guestActions.apply({ action: 'household.split', householdId: id, guestIds: [kit.id] }, admin),
    ]);
    if (sent.status === 'rejected') expect(sent.reason).toBeInstanceOf(StaleChangeError);
    const answer = await store.getLatestRSVPForParty([kit.id], 'france');
    expect(answer === null).toBe(sent.status === 'rejected');
  }
});

test('deleting an RSVP makes the form blank again and keeps the history', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill' },
  ]);
  const both = [ada.id, bo.id];
  expect(await store.deleteRSVP(ada.id, 'france')).toBe(false);
  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, true]], [events.Ceremony]));
  await store.submitRSVP(ada.id, reply('nyc', [[ada, true], [bo, true]], [events.Dinner]));

  expect(await store.deleteRSVP(bo.id, 'france')).toBe(true);
  expect(await store.getLatestRSVPForParty(both, 'france')).toBeNull();
  expect((await store.getLatestRSVPForParty(both, 'nyc'))?.status).toBe('Attending');
  expect((await store.getAttendingEvents(ada.id)).map((event) => event.name)).toEqual(['Dinner']);
  expect((await db.select().from(rsvpSubmissions)).map((row) => row.kind).sort()).toEqual(['reply', 'reply', 'reset']);
});

test('someone disabled for a wedding leaves its form and keeps their answer', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill' },
  ]);
  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, true]], [events.Ceremony]));
  const disable = { guestIds: [bo.id], weddings: ['france' as const] };
  const { calendarGuestIds } = await guestActions.apply({ ...disable, action: 'guest.disable' }, admin);

  expect(calendarGuestIds).toEqual([bo.id]);
  expect((await store.getGuestById(bo.id))?.eventInvitations).toEqual(['nyc']);
  expect((await store.getRsvpParty(ada.id, 'france')).map((guest) => guest.id)).toEqual([ada.id]);
  expect(await store.getRsvpParty(ada.id, 'nyc')).toHaveLength(2);
  expect(await store.getAttendingEvents(bo.id)).toEqual([]);

  // The remaining person answers alone; a form still showing both is out of date.
  await expect(store.submitRSVP(ada.id, reply('france', [[ada, false], [bo, false]]))).rejects.toThrow(/reload/);
  await store.submitRSVP(ada.id, reply('france', [[ada, false]]));

  await guestActions.apply({ ...disable, action: 'guest.enable' }, admin);
  expect((await store.getLatestRSVPForParty([ada.id, bo.id], 'france'))?.attendanceById).toEqual({ [ada.id]: false, [bo.id]: true });
  expect((await store.getAttendingEvents(bo.id)).map((event) => event.name)).toEqual(['Ceremony']);
});

test('a household invited only in part to a wedding shows only those invited, until the rest are', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill', invitedFrance: false },
  ]);
  const party = async (wedding: 'nyc' | 'france') => (await store.getRsvpParty(ada.id, wedding)).map((guest) => guest.id);
  expect(await party('france')).toEqual([ada.id]);
  expect(await party('nyc')).toEqual([ada.id, bo.id]);
  await expect(store.submitRSVP(bo.id, reply('france', [[bo, true]], [events.Ceremony]))).rejects.toThrow(StaleChangeError);
  await store.submitRSVP(ada.id, reply('france', [[ada, true]], [events.Ceremony]));

  await guestActions.apply({ action: 'guest.enable', guestIds: [bo.id], weddings: ['france'] }, admin);
  expect(await party('france')).toEqual([ada.id, bo.id]);
  expect((await store.getLatestRSVPForParty([ada.id, bo.id], 'france'))?.attendanceById).toEqual({ [ada.id]: true });
});

test('a guest can only change email addresses in their own household', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill' },
  ]);
  const as = { channel: 'website', guestId: ada.id } as const;
  await store.updateGuestEmail(bo.id, 'bo@example.com', as);
  const { householdId } = (await db.select().from(guests).where(eq(guests.id, ada.id)))[0];
  await guestActions.apply({ action: 'household.split', householdId, guestIds: [bo.id] }, admin);

  await expect(store.updateGuestEmail(bo.id, 'ada@example.com', as)).rejects.toThrow(StaleChangeError);
  expect((await store.getGuestByIdUncached(bo.id))?.email).toBe('bo@example.com');
});

test('only an admin can change our own email: not a guest login, and not an AI', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill', email: 'ada@example.com' }]);
  await db.insert(admins).values({ name: 'Ada', role: 'owner', guestId: ada.id, webauthnUserId: new Uint8Array(32) });
  const form = reply('france', [[ada, true]], [events.Brunch]);

  await expect(store.updateGuestEmail(ada.id, 'other@example.com')).rejects.toThrow(InvalidChangeError);
  await expect(store.submitRSVP(ada.id, form, undefined, new Map([[ada.id, 'other@example.com']]))).rejects.toThrow(InvalidChangeError);
  await store.submitRSVP(ada.id, form);
  await store.updateGuestEmail(ada.id, 'new@example.com', { channel: 'admin' });
  // Nor can an AI put the old address back by undoing that.
  const [edit] = await db.select().from(auditLog).where(eq(auditLog.channel, 'admin'));
  await expect(guestActions.undo(edit.batchId!, { channel: 'claude' })).rejects.toThrow(InvalidChangeError);
  expect((await store.getGuestByIdUncached(ada.id))?.email).toBe('new@example.com');
  await guestActions.undo(edit.batchId!, admin);
  expect((await store.getGuestByIdUncached(ada.id))?.email).toBe('ada@example.com');
});

test('someone moved out while waiting for the household can no longer change its emails', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill' }, { firstName: 'Bo', lastName: 'Quill', email: 'bo@example.com' },
  ]);
  const [{ householdId }] = await db.select().from(guests).where(eq(guests.id, ada.id));
  const [elsewhere] = await db.insert(households).values({}).returning();
  let waiting: Promise<unknown> | undefined;
  await db.transaction(async (tx) => {
    await tx.select().from(households).where(eq(households.id, householdId)).for('update');
    waiting = store.updateGuestEmail(bo.id, 'ada@example.com', { channel: 'website', guestId: ada.id }).then(() => 'changed', (error) => error);
    // Until the other request is stuck on the lock, it hasn't read the old household yet.
    await expect.poll(async () => (await db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rowCount).toBe(1);
    await tx.update(guests).set({ householdId: elsewhere.id }).where(eq(guests.id, ada.id));
  });
  expect(await waiting).toBeInstanceOf(StaleChangeError);
  expect((await store.getGuestByIdUncached(bo.id))?.email).toBe('bo@example.com');
});

test('removed guests disappear, unknown IDs are harmless, and marking an invite sent never goes back', async ({ db }) => {
  const { guests: [ada, bo] } = await addHousehold(db, [
    { firstName: 'Ada', lastName: 'Quill', mailStatusNyc: 'Received' },
    { firstName: 'Bo', lastName: 'Quill', removedAt: new Date() },
  ]);
  expect((await store.getGuestById(ada.id))?.relatedGuestIds).toEqual([]);
  expect(await store.getGuestById(bo.id)).toBeNull();
  expect(await store.getGuestByIdUncached(bo.id)).toBeNull();
  expect(await store.getGuestByIdUncached('fallback:ada')).toBeNull();
  expect(await store.getGuestParty('nobody')).toEqual([]);
  await expect(store.submitRSVP(bo.id, reply('nyc', [[bo, true]]))).rejects.toThrow(StaleChangeError);

  await store.markInviteSent(ada.id, 'nyc');
  await store.markInviteSent(ada.id, 'france');
  expect(await store.getGuestById(ada.id)).toMatchObject({ nycInviteStatus: 'Received', franceSaveTheDateStatus: 'Mailed' });
  await store.updateGuestEmail(ada.id, 'ada@example.com');
  expect((await store.getGuestById(ada.id))?.email).toBe('ada@example.com');
});
