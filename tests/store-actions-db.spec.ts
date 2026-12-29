import { asc, eq } from 'drizzle-orm';
import { auditLog, guests, households, rsvpAnswers, rsvpSubmissions } from '../src/db/schema';
import { loadFacts } from '../src/lib/budget/load';
import { guestActions } from '../src/lib/store/actions';
import type { GuestActionInput } from '../src/lib/store/contract';
import { StaleChangeError } from '../src/lib/store/errors';
import * as store from '../src/lib/store/postgres';
import { recordStore } from '../src/lib/store/records';
import { expect, test } from './helpers-db';
import { addEvents, addHousehold, reply } from './helpers-store';

const admin = { channel: 'admin' } as const;
const { preview, apply, undo } = guestActions;

type Recording = Extract<GuestActionInput, { action: 'rsvp.record' }>;
const record = (wedding: Recording['wedding'], answers: Recording['answers'], rest: Partial<Recording> = {}): Recording => ({
  action: 'rsvp.record', wedding, answers, receivedVia: 'phone', ...rest,
});

const family = [
  { firstName: 'Ada', lastName: 'Quill' },
  { firstName: 'Bo', lastName: 'Quill' },
  { firstName: 'Kit', lastName: 'Quill' },
  { firstName: 'Wren', lastName: 'Quill' },
];

test('split, reply differently, merge, reply together: answers change only through their own form', async ({ db }) => {
  const events = await addEvents(db);
  const { id: home, guests: [ada, bo, kit, wren] } = await addHousehold(db, family);
  const everyone = [ada.id, bo.id, kit.id, wren.id];
  const answers = async () =>
    Object.fromEntries(
      (await db.select().from(rsvpAnswers).orderBy(asc(rsvpAnswers.guestId))).map((row) => [
        row.guestId, [row.attending, row.submissionId, row.stayingFriday],
      ])
    );
  const eventsOf = async (id: string) => (await store.getAttendingEvents(id)).map((event) => event.name);
  const together = (attending: boolean) => reply('france', [[ada, attending], [bo, attending], [kit, attending], [wren, attending]], [events.Ceremony]);

  await store.submitRSVP(ada.id, together(true));
  const beforeSplit = await answers();
  const split = await apply({ action: 'household.split', householdId: home, guestIds: [kit.id, wren.id], label: 'Kit and Wren' }, admin);
  expect(split.calendarGuestIds).toEqual([]);
  expect(await answers()).toEqual(beforeSplit);
  const kids = (await db.select().from(guests).where(eq(guests.id, kit.id)))[0].householdId;

  // A form opened before the split covers people it no longer speaks for.
  await expect(store.submitRSVP(ada.id, together(false))).rejects.toThrow(/reload the page/);
  expect(await answers()).toEqual(beforeSplit);
  // Each side is pre-filled with its own part of the shared reply.
  expect(await store.getLatestRSVPForParty([kit.id, wren.id], 'france')).toMatchObject({
    guestIds: [kit.id, wren.id], guestsAttending: 'Kit Quill, Wren Quill', status: 'Attending',
  });

  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, true]], [events.Ceremony, events['Welcome dinner']], { details: { accommodation: 'yes' } }));
  expect((await answers())[kit.id]).toEqual(beforeSplit[kit.id]);
  await store.submitRSVP(kit.id, reply('france', [[kit, true], [wren, false]], [events.Brunch]));

  const beforeMerge = await answers();
  await apply({ action: 'household.merge', intoHouseholdId: home, householdIds: [kids] }, admin);
  expect(await answers()).toEqual(beforeMerge);
  expect(await eventsOf(ada.id)).toEqual(['Welcome dinner', 'Ceremony']);
  expect(await eventsOf(kit.id)).toEqual(['Brunch']);
  expect(await eventsOf(wren.id)).toEqual([]);
  expect(await store.getLatestRSVPForParty(everyone, 'france')).toMatchObject({
    status: 'Partial',
    attendanceById: { [ada.id]: true, [bo.id]: true, [kit.id]: true, [wren.id]: false },
  });
  // Now the two old forms are the ones out of date.
  await expect(store.submitRSVP(kit.id, reply('france', [[kit, false], [wren, false]]))).rejects.toThrow(StaleChangeError);

  await store.submitRSVP(wren.id, together(true));
  const final = Object.values(await answers());
  expect(new Set(final.map(([, submission]) => submission)).size).toBe(1);
  for (const id of everyone) expect(await eventsOf(id)).toEqual(['Ceremony']);
});

test('apply does what the preview said, and refuses once anything it showed has changed', async ({ db }) => {
  const { id, guests: [ada, bo] } = await addHousehold(db, family);
  const inputs: Exclude<GuestActionInput, { action: 'rsvp.record' | 'rsvp.nights' | 'household.merge' }>[] = [
    { action: 'household.split', householdId: id, guestIds: [bo.id] },
    { action: 'guest.disable', guestIds: [ada.id], weddings: ['nyc'] },
  ];
  for (const input of inputs) {
    const shown = await preview(input);
    expect(shown.rows.length).toBeGreaterThan(0);
    await recordStore.update('guests', input.guestIds[0], { notes: `edited for ${input.action}` }, admin);
    await expect(apply(input, admin, shown.fingerprint)).rejects.toThrow(StaleChangeError);
    // Someone else's preview must not be usable for a different request either.
    await expect(apply({ ...input, guestIds: [ada.id, bo.id] }, admin, shown.fingerprint)).rejects.toThrow(StaleChangeError);
    await apply(input, admin, (await preview(input)).fingerprint);
  }
});

test('a reset warns when it cannot be answered, clears only those chosen, and can be undone', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, family.slice(0, 2));
  const { guests: [silent] } = await addHousehold(db, [{ firstName: 'Zed', lastName: 'Orlo' }]);
  await store.submitRSVP(ada.id, reply('nyc', [[ada, true], [bo, true]], [events.Dinner]));
  const before = await store.getLatestRSVPForParty([ada.id, bo.id], 'nyc');

  const input: GuestActionInput = { action: 'rsvp.reset', guestIds: [bo.id, silent.id], wedding: 'nyc' };
  const previous = process.env.FEATURE_NYC_RSVP_LOCKED;
  process.env.FEATURE_NYC_RSVP_LOCKED = 'true';
  try {
    const { warnings, rows } = await preview(input);
    expect(warnings).toContain("NYC RSVPs are closed, so they can't reply again.");
    expect(warnings.join()).toContain('Zed Orlo');
    expect(rows.map((row) => row.label)).toEqual(['Bo Quill']);
  } finally {
    if (previous === undefined) delete process.env.FEATURE_NYC_RSVP_LOCKED;
    else process.env.FEATURE_NYC_RSVP_LOCKED = previous;
  }

  const reset = await apply(input, admin);
  expect(reset.warnings).not.toContain("NYC RSVPs are closed, so they can't reply again.");
  expect(reset.calendarGuestIds).toEqual([bo.id]);
  expect((await store.getLatestRSVPForParty([ada.id, bo.id], 'nyc'))?.attendanceById).toEqual({ [ada.id]: true });
  await expect(apply(input, admin)).rejects.toThrow(/Nothing would change/);

  const undone = await undo(reset.batchId, admin);
  expect(undone.calendarGuestIds).toEqual([bo.id]);
  expect(await store.getLatestRSVPForParty([ada.id, bo.id], 'nyc')).toEqual(before);
  // Undoing the undo is allowed; undoing the same thing twice is not.
  await expect(undo(reset.batchId, admin)).rejects.toThrow(StaleChangeError);
  await undo(undone.batchId, admin);
  expect((await store.getLatestRSVPForParty([ada.id, bo.id], 'nyc'))?.attendanceById).toEqual({ [ada.id]: true });
});

test('changing nights leaves the rest of the reply alone, and tells “not staying” from “hasn’t said”', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo, kit, wren] } = await addHousehold(db, family);
  // A room was asked for before the form asked which nights, and Kit isn't coming.
  await store.submitRSVP(
    ada.id,
    reply('france', [[ada, true], [bo, true], [kit, false], [wren, true]], [events.Ceremony], { dietary: 'No nuts', details: { accommodation: 'yes', stayingFriday: false, stayingSaturday: false } })
  );
  const nights = async () =>
    Object.fromEntries((await loadFacts(db)).guests.map((one) => [one.id, [one.stayingFriday, one.stayingSaturday, one.nightsUnknown]]));
  expect((await nights())[ada.id]).toEqual([false, false, true]);
  const before = await store.getLatestRSVPForParty([ada.id, bo.id, kit.id, wren.id], 'france');

  const input: GuestActionInput = {
    action: 'rsvp.nights',
    nights: [{ guestId: ada.id, stayingFriday: false, stayingSaturday: true }, { guestId: bo.id, stayingFriday: false, stayingSaturday: false }],
  };
  const shown = await preview(input);
  expect(shown.rows.map((row) => [row.label, row.after]).sort()).toEqual([['Ada Quill', 'Saturday'], ['Bo Quill', 'not staying']]);
  const saved = await apply(input, admin, shown.fingerprint);
  // Bo's "neither" counts although Ada asked for a room, and Wren still hasn't said.
  expect(await nights()).toMatchObject({ [ada.id]: [false, true, false], [bo.id]: [false, false, false], [wren.id]: [false, false, true] });
  const after = await store.getLatestRSVPForParty([ada.id, bo.id, kit.id, wren.id], 'france');
  expect(after).toMatchObject({ dietary: 'No nuts', attendanceById: before!.attendanceById, eventsAttending: before!.eventsAttending });

  await undo(saved.batchId, admin);
  expect((await nights())[ada.id]).toEqual([false, false, true]);
  await expect(preview({ action: 'rsvp.nights', nights: [{ guestId: kit.id, stayingFriday: true, stayingSaturday: false }] })).rejects.toThrow(/Not recorded as coming to France: Kit Quill/);
});

test('undoing a merge puts everyone back, unless something moved since', async ({ db }) => {
  const one = await addHousehold(db, family.slice(0, 2), 'One');
  const two = await addHousehold(db, [...family.slice(2), { firstName: 'Old', lastName: 'Friend', removedAt: new Date() }], 'Two');
  const place = async () =>
    Object.fromEntries((await db.select().from(guests)).map((row) => [row.firstName, row.householdId]));
  const before = await place();
  const input: GuestActionInput = { action: 'household.merge', intoHouseholdId: one.id, householdIds: [two.id] };

  const merged = await apply(input, admin);
  expect(new Set(Object.values(await place()))).toEqual(new Set([one.id]));
  await undo(merged.batchId, admin);
  expect(await place()).toEqual(before);
  expect((await db.select().from(households)).every((row) => row.removedAt === null)).toBe(true);
  const last = (await db.select().from(auditLog).orderBy(asc(auditLog.id))).at(-1);
  expect(last?.undoesBatchId).toBe(merged.batchId);

  const again = await apply(input, admin);
  await recordStore.update('guests', two.guests[0].id, { dietary: 'Fish' }, admin);
  await expect(undo(again.batchId, admin)).rejects.toThrow(StaleChangeError);
  expect(new Set(Object.values(await place()))).toEqual(new Set([one.id]));
});

test('undoing a split is refused when it would leave someone in a household that is gone', async ({ db }) => {
  const { id, guests: [, bo] } = await addHousehold(db, family);
  const split = await apply({ action: 'household.split', householdId: id, guestIds: [bo.id] }, admin);
  const created = (await db.select().from(guests).where(eq(guests.id, bo.id)))[0].householdId;
  await recordStore.create('guests', { firstName: 'New', householdId: created }, admin);
  await expect(undo(split.batchId, admin)).rejects.toThrow(StaleChangeError);
});

test('requests that make no sense are refused in words', async ({ db }) => {
  const events = await addEvents(db);
  const { id, guests: people } = await addHousehold(db, family.slice(0, 2));
  const other = await addHousehold(db, [{ firstName: 'Zed', lastName: 'Orlo', invitedNyc: false }]);
  const ids = people.map((row) => row.id);
  const cases: [GuestActionInput, RegExp][] = [
    [{ action: 'household.split', householdId: id, guestIds: ids }, /must stay/],
    [{ action: 'household.split', householdId: id, guestIds: [other.guests[0].id] }, /not in this household/],
    [{ action: 'household.merge', intoHouseholdId: id, householdIds: [id] }, /another household/],
    [{ action: 'guest.disable', guestIds: [], weddings: ['nyc'] }, /at least one guest/],
    [{ action: 'guest.disable', guestIds: ids, weddings: [] }, /NYC, France or both/],
    [{ action: 'rsvp.reset', guestIds: ['x'], wedding: 'nyc' }, /valid guest ID/],
    [record('nyc', [{ guestId: ids[0], attending: true }, { guestId: other.guests[0].id, attending: true }]), /Not invited to NYC: Zed Orlo/],
    [record('nyc', [{ guestId: ids[0], attending: true, stayingFriday: true }]), /Only someone attending France/],
    [record('france', [{ guestId: ids[0], attending: false, stayingSaturday: true }]), /Only someone attending France/],
    [record('france', [{ guestId: ids[0], attending: false, eventIds: [events.Brunch] }]), /isn't attending/],
    [record('france', [{ guestId: ids[0], attending: true, eventIds: [events.Dinner] }]), /isn't one of the France events/],
    [record('nyc', [{ guestId: ids[0], attending: true, eventIds: [events['Cancelled walk']] }]), /isn't one of the NYC events/],
    [record('nyc', [{ guestId: ids[0], attending: true }, { guestId: ids[0], attending: false }]), /listed twice/],
    [record('nyc', [{ guestId: ids[0], attending: true }], { receivedOn: '2999-01-01' }), /future/],
    [record('nyc', [{ guestId: ids[0], attending: true }], { receivedVia: 'website' as 'other' }), /how they told you/],
  ];
  for (const [input, message] of cases) await expect(apply(input, admin), JSON.stringify(input)).rejects.toThrow(message);
  expect((await preview({ action: 'guest.disable', guestIds: [ids[0]], weddings: ['nyc', 'france'] })).warnings.join()).toMatch(/no longer log in/);
  expect(await db.select().from(auditLog)).toHaveLength(0);
});

test('an answer given by phone covers only that person, works after NYC RSVPs close, and can be undone', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, [{ ...family[0], mailStatusNyc: 'Mailed', dietary: 'Vegan' }, family[1]]);
  const { guests: [zed] } = await addHousehold(db, [{ firstName: 'Zed', lastName: 'Orlo' }]);
  const input = record('nyc', [{ guestId: ada.id, attending: true }, { guestId: zed.id, attending: false }], {
    receivedOn: '2026-10-01', note: 'Called on Thursday',
  });
  const adminId = crypto.randomUUID();
  const guestsBefore = await db.select().from(guests).orderBy(asc(guests.id));

  process.env.FEATURE_NYC_RSVP_LOCKED = 'true';
  const shown = await preview(input);
  const saved = await apply(input, { channel: 'admin', adminId }, shown.fingerprint).finally(() => {
    delete process.env.FEATURE_NYC_RSVP_LOCKED;
  });
  expect(shown.warnings).toEqual([]);
  expect(shown.rows.map((row) => [row.label, row.before, row.after])).toEqual(
    expect.arrayContaining([
      // Left out means every Core event.
      ['Ada Quill', null, { attending: true, events: ['Dancing', 'Dinner'] }],
      ['Zed Orlo', null, { attending: false, events: [] }],
    ])
  );
  expect(saved.calendarGuestIds).toEqual([ada.id, zed.id].sort());

  const submissions = await db.select().from(rsvpSubmissions);
  expect(submissions).toHaveLength(2);
  expect(submissions.find((row) => row.householdId === ada.householdId)).toMatchObject({
    kind: 'reply', channel: 'admin', receivedVia: 'phone', submittedByAdminId: adminId, submittedByGuestId: null,
    status: 'Attending', guestsAttending: 'Ada Quill', notes: 'Called on Thursday',
    submittedAt: new Date('2026-10-01T12:00:00Z'), payload: { answers: [{ guestId: ada.id, attending: true }] },
  });
  // Names, email, dietary and mail status are not theirs to change.
  expect(await db.select().from(guests).orderBy(asc(guests.id))).toEqual(guestsBefore);

  const response = await store.getLatestRSVPForParty([ada.id, bo.id], 'nyc');
  expect(response).toMatchObject({ guestIds: [ada.id], attendanceById: { [ada.id]: true } });
  expect(await store.getLatestRSVP(bo.id, 'nyc')).toBeNull();
  expect((await store.getAttendingEvents(ada.id)).map((event) => event.id)).toEqual([events.Dinner, events.Dancing]);

  await undo(saved.batchId, admin);
  expect(await store.getLatestRSVPForParty([ada.id, bo.id], 'nyc')).toBeNull();
  expect(await store.getAttendingEvents(ada.id)).toEqual([]);
});

test('recording over a reply warns, keeps the rest of the form, and a later online reply replaces it all', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada, bo] } = await addHousehold(db, family.slice(0, 2));
  const both = [ada.id, bo.id];
  await store.submitRSVP(ada.id, reply('france', [[ada, true], [bo, true]], [events.Ceremony], {
    dietary: 'No nuts', message: 'Hello', details: { accommodation: 'yes', stayingSaturday: false },
  }));
  expect((await db.select().from(rsvpSubmissions))[0].receivedVia).toBe('website');
  const nights = async () =>
    Object.fromEntries((await db.select().from(rsvpAnswers)).map((row) => [row.guestId, [row.attending, row.stayingFriday, row.stayingSaturday]]));

  // Dated before the reply, yet it is what they were told last.
  const decline = record('france', [{ guestId: bo.id, attending: false }], { receivedVia: 'in person', receivedOn: '2026-01-05' });
  const { warnings } = await apply(decline, admin);
  expect(warnings).toEqual([
    'Replaces the answer already on record for Bo Quill.',
    'The answer on record is newer than 2026-01-05: Bo Quill.',
  ]);
  expect(await nights()).toEqual({ [ada.id]: [true, true, false], [bo.id]: [false, false, false] });
  expect(await store.getLatestRSVPForParty(both, 'france')).toMatchObject({
    status: 'Partial', guestsAttending: 'Ada Quill', dietary: 'No nuts', message: 'Hello',
    details: { accommodation: 'yes', stayingSaturday: false }, eventsAttending: [events.Ceremony],
  });
  expect(await store.getAttendingEvents(bo.id)).toEqual([]);

  await apply(record('france', [{ guestId: bo.id, attending: true, eventIds: [events.Brunch], stayingSaturday: true }]), admin);
  expect(await nights()).toEqual({ [ada.id]: [true, true, false], [bo.id]: [true, false, true] });
  expect((await store.getLatestRSVPForParty(both, 'france'))?.details).toMatchObject({ accommodation: 'yes', stayingFriday: true, stayingSaturday: true });
  expect((await store.getAttendingEvents(bo.id)).map((event) => event.name)).toEqual(['Brunch']);

  await store.submitRSVP(bo.id, reply('france', [[ada, true], [bo, true]], [events['Welcome dinner']]));
  const final = await db.select().from(rsvpAnswers);
  expect(new Set(final.map((row) => row.submissionId)).size).toBe(1);
  for (const id of both) expect((await store.getAttendingEvents(id)).map((event) => event.name)).toEqual(['Welcome dinner']);
});

test('sign-in and passkey history can never be undone, even mixed into another batch', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, family.slice(0, 1));
  const { batchId } = await recordStore.update('guests', ada.id, { car: 'Blue' }, admin);
  await db.insert(auditLog).values({ channel: 'admin', action: 'access.passkey-added', tableName: 'guests', rowKey: 'x', batchId });
  await expect(undo(batchId, admin)).rejects.toThrow(/Sign-in history/);
  expect((await db.select().from(guests))[0].car).toBe('Blue');
});

test('an answer is newer than the day someone told us only by the New York calendar', async ({ db }) => {
  const events = await addEvents(db);
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }]);
  await store.submitRSVP(ada.id, reply('france', [[ada, true]], [events.Ceremony]));
  const warningsAt = async (answeredAt: string) => {
    await db.update(rsvpAnswers).set({ answeredAt: new Date(answeredAt) });
    const told = record('france', [{ guestId: ada.id, attending: false }], { receivedOn: '2026-12-10' });
    return (await guestActions.preview(told)).warnings.filter((warning) => warning.includes('is newer'));
  };
  // 9 PM on the 10th in New York is already the 11th in UTC.
  expect(await warningsAt('2026-12-11T02:00:00Z')).toEqual([]);
  expect(await warningsAt('2026-12-11T05:30:00Z')).toHaveLength(1);
});
