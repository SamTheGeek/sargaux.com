import { and, eq } from 'drizzle-orm';
import type { Database } from '../src/db/client';
import { auditLog, days, events, expenses, gifts, guests, households, rsvpAnswers, rsvpEventChoices, rsvpSubmissions } from '../src/db/schema';
import { importInto, type ImportResult } from '../src/lib/import/apply';
import { exportWithRowIds, readIdMap } from '../src/lib/import/id-map';
import { mapExport } from '../src/lib/import/map';
import type { NotionExport } from '../src/lib/import/notion';
import { expect, test } from './helpers-db';
import { D, E, G, R, sampleExport, uuid, type FixtureOptions } from './import-fixture';

const LATER = '2027-01-15T12:00:00.000Z';
type Edit = NonNullable<FixtureOptions['edit']>;
const setValues = (table: string, id: string, values: Record<string, unknown>): Edit => (tables) =>
  void Object.assign(tables[table].find(([key]) => key === id)![1], values);
const without = (table: string, id: string): Edit => (tables) =>
  void (tables[table] = tables[table].filter(([key]) => key !== id));

const load = (db: Database, data: NotionExport, write = true, corrections?: unknown) =>
  importInto(db, data, mapExport(data, [], corrections), { write, exportName: 'sample' });
const mismatches = (result: ImportResult) => result.checks.flatMap((check) => check.mismatches.map((item) => `${check.name}: ${item}`));

async function run(db: Database, options?: FixtureOptions, corrections?: unknown) {
  const result = await load(db, sampleExport(options), true, corrections);
  expect(mismatches(result)).toEqual([]);
  expect(result.committed).toBe(true);
  return result;
}
const answerOf = async (db: Database, guestId: string, wedding: 'nyc' | 'france') =>
  (await db.select().from(rsvpAnswers).where(and(eq(rsvpAnswers.guestId, guestId), eq(rsvpAnswers.wedding, wedding))))[0];

/** What a reply on the new site leaves behind. */
async function replyOnSite(db: Database, guestId: string, at: string) {
  const [guest] = await db.select().from(guests).where(eq(guests.id, guestId));
  const submittedAt = new Date(at);
  const [submission] = await db.insert(rsvpSubmissions)
    .values({ wedding: 'nyc', householdId: guest.householdId, kind: 'reply', channel: 'website', submittedAt, status: 'Declined', payload: {} })
    .returning();
  const answer = { attending: false, submissionId: submission.id, answeredAt: submittedAt };
  await db.insert(rsvpAnswers).values({ guestId, wedding: 'nyc', ...answer })
    .onConflictDoUpdate({ target: [rsvpAnswers.guestId, rsvpAnswers.wedding], set: answer });
  await db.update(rsvpEventChoices).set({ attending: false, submissionId: submission.id })
    .where(and(eq(rsvpEventChoices.guestId, guestId), eq(rsvpEventChoices.eventId, E.dinner)));
  return submission.id;
}

test('a dry run checks everything and writes nothing', async ({ db }) => {
  const result = await load(db, sampleExport(), false);
  expect(mismatches(result)).toEqual([]);
  expect(result).toMatchObject({ committed: false, changes: { guests: { inserted: 5 } } });
  expect(await db.select().from(guests)).toEqual([]);
});

test('importing the same export twice changes nothing the second time', async ({ db }) => {
  await run(db);
  const before = await db.select().from(guests).orderBy(guests.id);
  const again = await run(db, { exportedAt: LATER });
  for (const [table, { inserted, updated, hidden }] of Object.entries(again.changes)) {
    expect({ table, inserted, updated, hidden }).toEqual({ table, inserted: 0, updated: 0, hidden: 0 });
  }
  expect(await db.select().from(guests).orderBy(guests.id)).toEqual(before);
  expect(await db.select().from(auditLog)).toHaveLength(1);
});

test('a mismatch with the export undoes the whole import', async ({ db }) => {
  const data = sampleExport();
  const mapped = mapExport(data, []);
  mapped.rows.guests[0].dietary = 'Not what Notion says';
  const result = await importInto(db, data, mapped, { write: true, exportName: 'sample' });
  expect(mismatches(result)).toHaveLength(1);
  expect(result.committed).toBe(false);
  expect(await db.select().from(guests)).toEqual([]);
});

test('a changed Notion reply adds a submission and updates the answers', async ({ db }) => {
  await run(db);
  await run(db, {
    exportedAt: LATER,
    edit: (tables) => {
      setValues('RSVP Responses', R.nyc, { Status: 'Declined', 'Guests Attending': '', 'Submitted At': '2027-01-10T10:00:00.000Z', Details: '{}' })(tables);
      for (const guest of [G.ana, G.cleo]) {
        const values = tables['Guest List'].find(([key]) => key === guest)![1];
        values['Events Attending'] = (values['Events Attending'] as string[]).filter((id) => id === E.ceremony);
      }
    },
  });
  const versions = await db.select().from(rsvpSubmissions).where(eq(rsvpSubmissions.notionPageId, R.nyc)).orderBy(rsvpSubmissions.submittedAt);
  expect(versions.map((row) => row.status)).toEqual(['Partial', 'Declined']);
  expect(await answerOf(db, G.ana, 'nyc')).toMatchObject({ attending: false, submissionId: versions[1].id });
  const chosen = await db.select().from(rsvpEventChoices).where(and(eq(rsvpEventChoices.guestId, G.ana), eq(rsvpEventChoices.attending, true)));
  expect(chosen.map((row) => row.eventId)).toEqual([E.ceremony]);
});

for (const { name, guest, at, notionAt, kept } of [
  { name: 'newer than Notion’s is kept', guest: G.ana, at: '2027-01-05T10:00:00.000Z', notionAt: '2026-09-01T10:00:00.000Z', kept: true },
  { name: 'older than a new Notion reply gives way', guest: G.ana, at: '2027-01-05T10:00:00.000Z', notionAt: '2027-01-10T10:00:00.000Z', kept: false },
  { name: 'is never replaced by hand-made links', guest: G.dov, at: '2026-12-29T10:00:00.000Z', notionAt: '2026-09-01T10:00:00.000Z', kept: true },
]) {
  test(`a reply on the new site ${name}`, async ({ db }) => {
    await run(db);
    const submissionId = await replyOnSite(db, guest, at);
    await run(db, { exportedAt: LATER, edit: setValues('RSVP Responses', R.nyc, { 'Submitted At': notionAt }) });
    const answer = await answerOf(db, guest, 'nyc');
    expect(answer.attending).toBe(!kept);
    expect(answer.submissionId === submissionId).toBe(kept);
  });
}

test('a real reply replaces the answer made from links', async ({ db }) => {
  await run(db);
  expect(await answerOf(db, G.dov, 'nyc')).toMatchObject({ attending: true });
  await run(db, {
    exportedAt: LATER,
    edit: (tables) => {
      setValues('Guest List', G.dov, { 'Events Attending': [] })(tables);
      tables['RSVP Responses'].push([uuid(33), { Response: 'Dov Placeholder — NYC', Guest: [G.dov], Event: 'NYC', Status: 'Declined', 'Submitted At': '2027-01-10T10:00:00.000Z', Details: '{}' }]);
    },
  });
  expect(await answerOf(db, G.dov, 'nyc')).toMatchObject({ attending: false, submissionId: uuid(33) });
});

test('a response deleted in Notion counts as not replied, and stays in the history', async ({ db }) => {
  await run(db);
  await run(db, {
    exportedAt: LATER,
    edit: (tables) => {
      without('RSVP Responses', R.france)(tables);
      setValues('Guest List', G.ana, { 'Events Attending': [E.dinner, E.dancing], 'Staying Fri Night': false })(tables);
      setValues('Guest List', G.ben, { 'Events Attending': [] })(tables);
    },
  });
  expect(await answerOf(db, G.ana, 'france')).toMatchObject({ attending: null, stayingFriday: false });
  expect(await db.select().from(rsvpSubmissions).where(eq(rsvpSubmissions.id, R.france))).toHaveLength(1);
});

test('a row edited on the new site is kept, and a clash with Notion is reported', async ({ db }) => {
  await run(db);
  const log = (rowKey: string, before: Record<string, unknown>, after: Record<string, unknown>) =>
    db.insert(auditLog).values({ channel: 'website', action: 'guest.update', tableName: 'guests', rowKey, before, after, batchId: uuid(1) });
  await db.update(guests).set({ car: 'Bus' }).where(eq(guests.id, G.dov));
  await log(G.dov, { car: null }, { car: 'Bus' });
  await db.update(guests).set({ dietary: 'Vegan' }).where(eq(guests.id, G.eva));
  await log(G.eva, { dietary: null }, { dietary: 'Vegan' });

  const result = await run(db, { exportedAt: LATER, edit: setValues('Guest List', G.eva, { 'Dietary Needs': 'No nuts' }) });
  const byId = new Map((await db.select().from(guests)).map((row) => [row.id, row]));
  expect(byId.get(G.dov)?.car).toBe('Bus');
  expect(byId.get(G.eva)?.dietary).toBe('Vegan');
  expect(result.changes.guests.kept).toBe(2);
  // Only Eva's row changed in both places.
  expect(result.conflicts).toHaveLength(1);
  expect(result.conflicts[0]).toContain(G.eva);
});

test('rows gone from Notion are hidden; rows made on the new site are not', async ({ db }) => {
  await run(db);
  const [mine] = await db.insert(gifts).values({ name: 'Made on the site' }).returning();
  await db.insert(auditLog).values({ channel: 'website', action: 'gift.create', tableName: 'gifts', rowKey: mine.id, before: null, after: {}, batchId: uuid(1) });
  const result = await run(db, { exportedAt: LATER, edit: without('Registry Gifts & Thank-You Notes', uuid(71)) });
  expect(result.changes.gifts.hidden).toBe(1);
  const removed = new Map((await db.select().from(gifts)).map((row) => [row.id, row.removedAt !== null]));
  expect(removed).toEqual(new Map([[uuid(71), true], [mine.id, false]]));
});

test('a household that loses its links splits, and nobody is left in a hidden one', async ({ db }) => {
  await run(db);
  await run(db, {
    exportedAt: LATER,
    edit: (tables) => {
      setValues('Guest List', G.ana, { 'Related Guests': [G.ben] })(tables);
      setValues('Guest List', G.cleo, { 'Related Guests': [] })(tables);
    },
  });
  const homes = new Map((await db.select().from(guests)).map((row) => [row.id, row.householdId]));
  expect(homes.get(G.cleo)).not.toBe(homes.get(G.ana));
  const hidden = (await db.select().from(households)).filter((row) => row.removedAt).map((row) => row.id);
  expect([...homes.values()].filter((id) => hidden.includes(id))).toEqual([]);
});

test.describe('corrections file', () => {
  const NEW_LINE = 'bar-service';
  const decisions = {
    decidedOn: '2026-12-29',
    guests: {
      // Moves in with Eva, bringing the answers Ana gave for them both.
      [G.ben]: { household: G.eva, isBaby: true, isChild: true },
      // Has a Notion reply that says yes.
      [G.cleo]: { answers: { nyc: { attending: false, receivedVia: 'text' } } },
      // Linked by hand, but did not say so.
      [G.dov]: { invited: { nyc: false, france: true }, answers: { nyc: { attending: null } } },
      // Marked Declined by hand, but said yes in person.
      [G.eva]: { answers: { nyc: { attending: true, eventIds: [E.dinner], receivedVia: 'in person', receivedOn: '2026-09-20', note: 'Told Ana' } } },
    },
    nycExpenses: {
      change: { [uuid(65)]: { unitPrice: 120, status: 'Confirmed', note: 'As paid' } },
      add: { [NEW_LINE]: { name: 'Bar service', category: 'Catering', day: 'NYC', unitPrice: 400 } },
    },
  };

  /** Everything the file decided, as stored. */
  async function state(db: Database) {
    const lines = (await db.select().from(expenses)).filter((row) => row.wedding === 'nyc' && !row.removedAt);
    const byId = new Map((await db.select().from(guests)).map((row) => [row.id, row]));
    const [ana, ben, cleo, dov, eva] = Object.values(G).map((id) => byId.get(id)!);
    return {
      cleo: (await answerOf(db, G.cleo, 'nyc'))?.attending,
      dov: (await answerOf(db, G.dov, 'nyc'))?.attending ?? null,
      eva: (await answerOf(db, G.eva, 'nyc'))?.attending,
      dovInvited: [dov.invitedNyc, dov.invitedFrance],
      ben: [ben.isBaby, ben.isChild, ben.householdId === eva.householdId, ben.householdId === ana.householdId, cleo.householdId === ana.householdId],
      benFrance: (await answerOf(db, G.ben, 'france'))?.attending,
      lines: lines.map((row) => [row.name, row.unitPrice, row.status]).sort(),
    };
  }
  const decided = {
    cleo: false, dov: null, eva: true, dovInvited: [false, true], ben: [true, false, true, false, true], benFrance: true,
    lines: [['Bar service', 400, 'Not started'], ['Cake', 120, 'Confirmed']],
  };

  for (const { name, imported } of [
    { name: 'a first import', imported: false },
    { name: 'data that is already imported', imported: true },
  ]) {
    test(`is applied to ${name}, and importing again keeps it`, async ({ db }) => {
      if (imported) await run(db);
      const first = await run(db, undefined, decisions);
      expect(first.checks.filter((check) => check.name.startsWith('Corrections file')).every((check) => check.compared > 0)).toBe(true);
      expect(await state(db)).toEqual(decided);
      const again = await run(db, { exportedAt: LATER }, decisions);
      expect(Object.values(again.changes).reduce((sum, tally) => sum + tally.inserted + tally.updated + tally.hidden, 0)).toBe(0);
      expect(await state(db)).toEqual(decided);
    });
  }

  test('a recorded answer keeps how, when and the note', async ({ db }) => {
    await run(db, undefined, decisions);
    const answer = await answerOf(db, G.eva, 'nyc');
    const [submission] = await db.select().from(rsvpSubmissions).where(eq(rsvpSubmissions.id, answer.submissionId));
    expect(submission).toMatchObject({ kind: 'import', receivedVia: 'in person', notes: 'Told Ana', submittedAt: new Date('2026-09-20T12:00:00Z') });
    const imported = await db.select().from(rsvpSubmissions).where(eq(rsvpSubmissions.id, R.nyc));
    expect(imported[0].receivedVia).toBeNull();
  });

  test('a removed expense stays in the database, hidden', async ({ db }) => {
    await run(db, undefined, { decidedOn: '2026-12-29', nycExpenses: { remove: { [uuid(65)]: 'Never bought' } } });
    expect((await db.select().from(expenses).where(eq(expenses.id, uuid(65))))[0].removedAt).not.toBeNull();
  });

  for (const imported of [false, true]) {
    test(`a merged day is hidden and everything on it moves, ${imported ? 'even if imported before' : 'from the start'}`, async ({ db }) => {
      const PARTY = uuid(330);
      const edit: Edit = (tables) => {
        tables['Wedding Timeline'].push([PARTY, { Event: 'NYC Party', Location: 'NYC', Date: '2026-10-11', Status: 'Not Started' }]);
      };
      // The new line names the old day, which is the same place now.
      const file = { ...decisions, days: { [D.nyc]: { mergeInto: PARTY, reason: 'The same day' } } };
      if (imported) {
        await run(db, { edit });
        await db.insert(expenses).values({ id: uuid(331), wedding: 'nyc', name: 'Made on the new site', dayId: D.nyc });
      }
      for (let time = 0; time < 2; time++) {
        const result = await run(db, { edit, exportedAt: LATER }, file);
        expect(mismatches(result)).toEqual([]);
        if (time) expect(Object.values(result.changes).every((tally) => !tally.inserted && !tally.updated && !tally.hidden)).toBe(true);
        const on = async (dayId: string) => [
          (await db.select().from(events).where(eq(events.dayId, dayId))).length,
          (await db.select().from(expenses).where(eq(expenses.dayId, dayId))).map((row) => row.name).sort(),
        ];
        expect(await on(D.nyc)).toEqual([0, []]);
        expect(await on(PARTY)).toEqual([2, imported ? ['Bar service', 'Made on the new site'] : ['Bar service']]);
        const [old] = await db.select().from(days).where(eq(days.id, D.nyc));
        expect(old.removedAt).not.toBeNull();
      }
    });
  }

  test('an earlier reply stays with the household that sent it', async ({ db }) => {
    // Everyone who sent Ana's replies ends up elsewhere, so that household is left empty.
    const guestsMoved = Object.fromEntries([G.ana, G.ben, G.cleo].map((id) => [id, { household: G.eva }]));
    await run(db);
    const [before] = await db.select().from(guests).where(eq(guests.id, G.ana));
    await db.execute('truncate households, audit_log cascade');
    for (let time = 0; time < 2; time++) {
      const result = await run(db, undefined, { decidedOn: '2026-12-29', guests: guestsMoved });
      expect(result.changes.households.inserted).toBe(time === 0 ? 3 : 0);
    }
    const old = (await db.select().from(households)).find((row) => row.id === before.householdId);
    expect(old?.removedAt).not.toBeNull();
    const [reply] = await db.select().from(rsvpSubmissions).where(eq(rsvpSubmissions.id, R.france));
    expect(reply.householdId).toBe(before.householdId);
    expect(await answerOf(db, G.ana, 'france')).toMatchObject({ attending: true, submissionId: R.france });
  });

  for (const imported of [false, true]) {
    test(`a removed guest is hidden, without answers, ${imported ? 'even if imported before' : 'from the start'}`, async ({ db }) => {
      if (imported) await run(db);
      const file = { decidedOn: '2026-12-29', guests: { [G.cleo]: { remove: 'Entered twice' } } };
      await run(db, undefined, file);
      const [cleo] = await db.select().from(guests).where(eq(guests.id, G.cleo));
      expect(cleo.removedAt).not.toBeNull();
      expect((await answerOf(db, G.cleo, 'nyc'))?.attending ?? null).toBeNull();
      expect((await db.select().from(rsvpEventChoices).where(eq(rsvpEventChoices.guestId, G.cleo))).filter((row) => row.attending)).toEqual([]);
      const again = await run(db, { exportedAt: LATER }, file);
      expect(again.changes.guests).toMatchObject({ inserted: 0, updated: 0, hidden: 0 });
    });
  }

  test('declining for one guest leaves a household that never replied unanswered', async ({ db }) => {
    const together: Edit = (tables) => {
      setValues('Guest List', G.dov, { 'Related Guests': [G.eva], 'Events Attending': [] })(tables);
      setValues('Guest List', G.eva, { 'Related Guests': [G.dov] })(tables);
    };
    await run(db, { edit: together }, { decidedOn: '2026-12-29', guests: { [G.dov]: { answers: { france: { attending: false, receivedVia: 'in person' } } } } });
    expect(await answerOf(db, G.dov, 'france')).toMatchObject({ attending: false });
    expect(await answerOf(db, G.eva, 'france')).toBeUndefined();
    expect(await answerOf(db, G.dov, 'nyc')).toBeUndefined();
  });

  test('a changed decision adds a new version of the answer', async ({ db }) => {
    await run(db, undefined, decisions);
    const first = (await answerOf(db, G.eva, 'nyc')).submissionId;
    await run(db, undefined, { ...decisions, guests: { [G.eva]: { answers: { nyc: { attending: false, receivedVia: 'phone', receivedOn: '2026-09-20' } } } } });
    const answer = await answerOf(db, G.eva, 'nyc');
    expect(answer.attending).toBe(false);
    expect(answer.submissionId).not.toBe(first);
  });

  test('a newer reply wins, whether from Notion or the new site', async ({ db }) => {
    await run(db, undefined, decisions);
    await replyOnSite(db, G.eva, '2027-01-05T10:00:00.000Z');
    await run(db, { exportedAt: LATER, edit: setValues('RSVP Responses', R.nyc, { 'Submitted At': '2027-01-10T10:00:00.000Z' }) }, decisions);
    expect((await answerOf(db, G.eva, 'nyc')).attending).toBe(false);
    expect((await answerOf(db, G.cleo, 'nyc')).attending).toBe(true);
  });

  test('an import that forgets the file is refused', async ({ db }) => {
    await run(db, undefined, decisions);
    await expect(load(db, sampleExport())).rejects.toThrow(/--corrections/);
    expect(await state(db)).toEqual(decided);
  });
});

test.describe('returning after a rollback', () => {
  // Rows made on the new site, and the pages the copy script made for them.
  const FAY = uuid(301);
  const BRUNCH = uuid(302);
  const MONDAY = uuid(303);
  const [FAY_HOME, CLEO_HOME, DOV_REPLY, FAY_REPLY] = [uuid(311), uuid(312), uuid(313), uuid(314)];
  const PAGE = { fay: uuid(401), brunch: uuid(402), monday: uuid(403), dovReply: uuid(411), fayReply: uuid(412), cleoReply: uuid(413) };
  const REPLIED = '2027-01-05T10:00:42.000Z';

  async function useNewSite(db: Database) {
    const log = (tableName: string, rowKey: string, before: Record<string, unknown> | null, after: Record<string, unknown>) =>
      db.insert(auditLog).values({ channel: 'admin', action: 'test', tableName, rowKey, before, after, batchId: uuid(1) });
    const [cleo] = await db.select().from(guests).where(eq(guests.id, G.cleo));
    const [dov] = await db.select().from(guests).where(eq(guests.id, G.dov));
    await db.insert(households).values([{ id: FAY_HOME, label: 'Fay' }, { id: CLEO_HOME, label: 'Cleo' }]);
    for (const id of [FAY_HOME, CLEO_HOME]) await log('households', id, null, {});
    await db.insert(days).values({ id: MONDAY, name: 'Monday', wedding: 'france', date: '2027-05-31', bedCap: 10, sortOrder: 9 });
    await log('days', MONDAY, null, {});
    await db.insert(events).values({ id: BRUNCH, name: 'Late brunch', type: 'Core', wedding: 'france', dayId: MONDAY, showOnWebsite: true, date: '2027-05-31' });
    await log('events', BRUNCH, null, {});
    await db.insert(guests).values({ id: FAY, householdId: FAY_HOME, firstName: 'Fay', lastName: 'Newcomer', invitedFrance: true, notes: 'Added late' });
    await log('guests', FAY, null, {});
    // Cleo moves out. Her answer still comes from the reply she shared.
    await db.update(guests).set({ householdId: CLEO_HOME }).where(eq(guests.id, G.cleo));
    await log('guests', G.cleo, { householdId: cleo.householdId }, { householdId: CLEO_HOME });

    const submittedAt = new Date(REPLIED);
    const base = { kind: 'reply', channel: 'website', submittedAt, payload: {} } as const;
    await db.insert(rsvpSubmissions).values([
      { ...base, id: DOV_REPLY, householdId: dov.householdId, wedding: 'nyc', status: 'Declined' },
      { ...base, id: FAY_REPLY, householdId: FAY_HOME, wedding: 'france', status: 'Attending' },
    ]);
    await db.update(rsvpAnswers).set({ attending: false, submissionId: DOV_REPLY, answeredAt: submittedAt }).where(eq(rsvpAnswers.guestId, G.dov));
    await db.update(rsvpEventChoices).set({ attending: false, submissionId: DOV_REPLY }).where(eq(rsvpEventChoices.guestId, G.dov));
    await db.insert(rsvpAnswers).values({ guestId: FAY, wedding: 'france', attending: true, submissionId: FAY_REPLY, answeredAt: submittedAt });
    await db.insert(rsvpEventChoices).values({ guestId: FAY, eventId: BRUNCH, attending: true, submissionId: FAY_REPLY });
  }

  /** Notion once the copy script is done. It keeps times to the minute. */
  const copied: Edit = (tables) => {
    setValues('Guest List', G.ana, { 'Related Guests': [G.ben] })(tables);
    setValues('Guest List', G.cleo, { 'Related Guests': [] })(tables);
    // The household's address and lines go to each of its people, and Cleo's new household got a copy.
    for (const id of [G.ana, G.ben, G.cleo]) {
      setValues('Guest List', id, { 'Mailing Address': { address: '1 Test Street', lat: 1.5 }, 'Envelope Names': 'Ana & Ben Sample' })(tables);
    }
    setValues('Guest List', G.dov, { 'Events Attending': [], RSVP: 'Declined' })(tables);
    tables['Wedding Timeline'].push([PAGE.monday, { Event: 'Monday', Location: 'France', Date: '2027-05-31', Status: 'Not Started' }]);
    tables['Event Catalog'].push([PAGE.brunch, { 'Event Name': 'Late brunch', 'Event Type': 'Core', Wedding: 'France', Day: [PAGE.monday], 'Event Date': '2027-05-31', 'Show on Website': true }]);
    tables['Guest List'].push([PAGE.fay, {
      'Name of Guest': 'Fay Newcomer', 'First Name': 'Fay', 'Last Name': 'Newcomer', 'Event Invitations': ['France'], RSVP: 'Attending',
      'NYC Invite Sent': 'N/A', 'France Save the Date Sent': 'N/A', 'Events Attending': [PAGE.brunch],
    }]);
    const details = (guestId: string, attending: boolean, eventsAttending: string[]) => JSON.stringify({ eventsAttending, attendance: [{ guestId, attending }] });
    const minute = '2027-01-05T10:00:00.000Z';
    setValues('RSVP Responses', R.nyc, {
      Guest: [G.ana, G.ben], 'Guests Attending': 'Ana Sample ',
      Details: JSON.stringify({ eventsAttending: [E.dinner, E.dancing], attendance: [{ guestId: G.ana, attending: true }, { guestId: G.ben, attending: false }] }),
    })(tables);
    tables['RSVP Responses'].push(
      [PAGE.dovReply, { Guest: [G.dov], Event: 'NYC', Status: 'Declined', 'Submitted At': minute, Details: details(G.dov, false, []) }],
      [PAGE.fayReply, { Guest: [PAGE.fay], Event: 'France', Status: 'Attending', 'Submitted At': minute, 'Guests Attending': 'Fay Newcomer', Details: details(PAGE.fay, true, [PAGE.brunch]) }],
      [PAGE.cleoReply, { Guest: [G.cleo], Event: 'NYC', Status: 'Attending', 'Submitted At': '2026-09-01T10:00:00.000Z', 'Guests Attending': 'Cleo Sample', Message: 'Can’t wait', Details: details(G.cleo, true, [E.dinner, E.dancing]) }]
    );
  };
  const mapFile = {
    days: { [MONDAY]: PAGE.monday }, events: { [BRUNCH]: PAGE.brunch }, guests: { [FAY]: PAGE.fay },
    responses: { [`${uuid(999)}:${DOV_REPLY}`]: PAGE.dovReply, [`${FAY_HOME}:${FAY_REPLY}`]: PAGE.fayReply, [`${CLEO_HOME}:${R.nyc}`]: PAGE.cleoReply },
  };
  async function comeBack(db: Database, { edit, file = mapFile, notInNotion }: { edit?: Edit; file?: object; notInNotion?: boolean } = {}) {
    const idMap = readIdMap(file);
    const data = exportWithRowIds(sampleExport({ exportedAt: LATER, edit: (tables) => { copied(tables); edit?.(tables); } }), idMap);
    return importInto(db, data, mapExport(data, []), { write: true, exportName: 'after', idMap, notInNotion });
  }
  const everything = async (db: Database) => ({
    guests: (await db.select().from(guests).orderBy(guests.id)).map(({ id, householdId, notes, createdAt }) => ({ id, householdId, notes, createdAt })),
    homes: await db.select().from(households).orderBy(households.id),
    events: await db.select({ id: events.id }).from(events).orderBy(events.id),
    days: await db.select({ id: days.id, bedCap: days.bedCap }).from(days).orderBy(days.id),
    submissions: await db.select({ id: rsvpSubmissions.id }).from(rsvpSubmissions).orderBy(rsvpSubmissions.id),
    answers: await db.select().from(rsvpAnswers).orderBy(rsvpAnswers.guestId, rsvpAnswers.wedding),
    choices: await db.select().from(rsvpEventChoices).orderBy(rsvpEventChoices.guestId, rsvpEventChoices.eventId),
  });

  test('with the ID map, nothing copied to Notion comes back as a second row', async ({ db }) => {
    await run(db);
    await useNewSite(db);
    const before = await everything(db);
    for (let time = 0; time < 2; time++) {
      const result = await comeBack(db);
      expect(mismatches(result)).toEqual([]);
      expect(result).toMatchObject({ committed: true, conflicts: [] });
      expect(await everything(db)).toEqual(before);
    }
  });

  test('replies and guests that arrived while on Notion are added', async ({ db }) => {
    await run(db);
    await useNewSite(db);
    const result = await comeBack(db, {
      edit: (tables) => {
        setValues('RSVP Responses', PAGE.fayReply, {
          Status: 'Declined', 'Guests Attending': '', 'Submitted At': '2027-01-10T10:00:00.000Z',
          Details: JSON.stringify({ eventsAttending: [], attendance: [{ guestId: PAGE.fay, attending: false }] }),
        })(tables);
        setValues('Guest List', PAGE.fay, { 'Events Attending': [] })(tables);
        tables['Guest List'].push([uuid(321), { 'Name of Guest': 'Gus Later', 'First Name': 'Gus', 'Last Name': 'Later', 'NYC Invite Sent': 'N/A', 'France Save the Date Sent': 'N/A' }]);
      },
    });
    expect(mismatches(result)).toEqual([]);
    expect(await answerOf(db, FAY, 'france')).toMatchObject({ attending: false, submissionId: PAGE.fayReply });
    expect(await answerOf(db, G.dov, 'nyc')).toMatchObject({ attending: false, submissionId: DOV_REPLY });
    expect(result.changes.guests.inserted).toBe(1);
  });

  test('a newer reply that the copy wrote over the old response page is not added again', async ({ db }) => {
    await run(db);
    const home = [G.ana, G.ben, G.cleo];
    const reply = await replyOnSite(db, G.ana, REPLIED);
    const answer = { attending: false, submissionId: reply, answeredAt: new Date(REPLIED) };
    for (const guestId of home) {
      await db.update(rsvpAnswers).set(answer).where(and(eq(rsvpAnswers.guestId, guestId), eq(rsvpAnswers.wedding, 'nyc')));
      for (const eventId of [E.dinner, E.dancing]) {
        await db.update(rsvpEventChoices).set({ attending: false, submissionId: reply })
          .where(and(eq(rsvpEventChoices.guestId, guestId), eq(rsvpEventChoices.eventId, eventId)));
      }
    }
    const before = await everything(db);
    const idMap = readIdMap({ days: {}, events: {}, guests: {}, responses: {} });
    const data = exportWithRowIds(sampleExport({
      exportedAt: LATER,
      edit: (tables) => {
        setValues('RSVP Responses', R.nyc, {
          Status: 'Declined', 'Guests Attending': '', Message: '', 'Submitted At': '2027-01-05T10:00:00.000Z',
          Details: JSON.stringify({ eventsAttending: [], attendance: home.map((guestId) => ({ guestId, attending: false })) }),
        })(tables);
        for (const guestId of home) {
          const row = tables['Guest List'].find(([id]) => id === guestId)![1];
          row['Events Attending'] = ((row['Events Attending'] ?? []) as string[]).filter((id) => id === E.ceremony);
        }
      },
    }), idMap);
    const result = await importInto(db, data, mapExport(data, []), { write: true, exportName: 'after', idMap });
    expect(mismatches(result)).toEqual([]);
    expect(await everything(db)).toEqual(before);
  });

  test('a page combining a household keeps each person on the reply their answer came from', async ({ db }) => {
    await run(db);
    // Ana answers again by phone. Ben and Cleo still stand by the imported reply.
    const phoned = await replyOnSite(db, G.ana, REPLIED);
    await db.update(rsvpAnswers).set({ submissionId: phoned, answeredAt: new Date(REPLIED) }).where(and(eq(rsvpAnswers.guestId, G.ana), eq(rsvpAnswers.wedding, 'nyc')));
    const before = await everything(db);
    const idMap = readIdMap({ days: {}, events: {}, guests: {}, responses: {} });
    const data = exportWithRowIds(sampleExport({ exportedAt: LATER, edit: setValues('RSVP Responses', R.nyc, { 'Submitted At': '2027-01-05T10:00:00.000Z' }) }), idMap);
    const result = await importInto(db, data, mapExport(data, []), { write: true, exportName: 'after', idMap });
    expect(mismatches(result)).toEqual([]);
    expect(await everything(db)).toEqual(before);
  });

  test('a map that does not fit this database is refused', async ({ db }) => {
    await run(db);
    await useNewSite(db);
    const { [FAY]: _fay, ...others } = mapFile.guests;
    await expect(comeBack(db, { file: { ...mapFile, guests: others } })).rejects.toThrow(/missing from the ID map/);
    await expect(comeBack(db, { file: { ...mapFile, events: { ...mapFile.events, [uuid(777)]: uuid(778) } } })).rejects.toThrow(/no row/);
    await expect(comeBack(db, { file: { ...mapFile, responses: { [`${FAY_HOME}:${uuid(777)}`]: PAGE.fayReply } } })).rejects.toThrow(/no submission/);
  });

  test('without a map, rows made on the new site need a yes; replies alone do not', async ({ db }) => {
    await run(db);
    await replyOnSite(db, G.dov, REPLIED);
    await run(db, { exportedAt: LATER });
    await useNewSite(db);
    const data = sampleExport({ exportedAt: LATER });
    await expect(load(db, data)).rejects.toThrow(/--id-map[\s\S]*--not-in-notion/);
    const result = await importInto(db, data, mapExport(data, []), { write: true, exportName: 'cutover day', notInNotion: true });
    expect(mismatches(result)).toEqual([]);
    expect(result.committed).toBe(true);
    expect(await db.select().from(guests).where(eq(guests.id, FAY))).toHaveLength(1);
  });
});
