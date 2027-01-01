import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { unmappedColumns } from '../src/lib/import/columns';
import { matchFiles, missingPaths } from '../src/lib/import/files';
import { readBudgetConstants, tiersFrom } from '../src/lib/import/formulas';
import { exportWithRowIds, readIdMap, withRowIds } from '../src/lib/import/id-map';
import { mapExport } from '../src/lib/import/map';
import { blocksToMarkdown, indexBlocks } from '../src/lib/import/markdown';
import type { NotionBlock } from '../src/lib/import/notion';
import { D, E, G, sampleExport, uuid, words, type FixtureOptions } from './import-fixture';

const map = (options?: FixtureOptions) => mapExport(sampleExport(options), []);
const kindsFor = (result: ReturnType<typeof map>, guestId: string) =>
  result.disagreements.filter((item) => item.guestId === guestId).map((item) => item.kind);

test.describe('households', () => {
  test('are everyone reachable through Related Guests, and singles get their own', () => {
    const { rows } = map();
    const home = new Map(rows.guests.map((guest) => [guest.id, guest.householdId]));
    expect(rows.households).toHaveLength(3);
    // Ben and Cleo are linked only through Ana.
    expect(home.get(G.ben)).toBe(home.get(G.ana));
    expect(home.get(G.cleo)).toBe(home.get(G.ana));
    expect(new Set([G.ana, G.dov, G.eva].map((id) => home.get(id))).size).toBe(3);
  });

  test('keep their ID when the rows arrive in another order', () => {
    const ids = (result: ReturnType<typeof map>) => result.rows.households.map((row) => row.id).sort();
    const reversed = map({ edit: (tables) => void tables['Guest List'].reverse() });
    expect(ids(reversed)).toEqual(ids(map()));
  });
});

test('names, aliases and envelope lines are stored exactly, spaces included', () => {
  const ana = map().rows.guests.find((guest) => guest.id === G.ana);
  expect(ana).toMatchObject({ lastName: 'Sample ', aka: ['Annie', 'Ana Example'] });
});

test('a household gets its first member’s address and everyone’s envelope lines', () => {
  const homeOf = (result: ReturnType<typeof map>) => {
    const { householdId } = result.rows.guests.find((guest) => guest.id === G.ana)!;
    return result.rows.households.find((home) => home.id === householdId);
  };
  expect(homeOf(map())).toMatchObject({ envelopeNames: ['Ana & Ben Sample'], mailingAddress: '1 Test Street', mailingPlace: { lat: 1.5 }, apartment: null });
  const torn = map({
    edit: (tables) =>
      void Object.assign(tables['Guest List'].find(([id]) => id === G.ben)![1], {
        'Mailing Address': { address: '2 Test Street' }, 'Envelope Names': 'Ben Sample', 'Apartment Nº': '9',
      }),
  });
  expect(homeOf(torn)).toMatchObject({ envelopeNames: ['Ana & Ben Sample', 'Ben Sample'], mailingAddress: '1 Test Street', apartment: null });
  expect(torn.remarks.join()).toContain('different addresses in Notion');
});

test.describe('RSVPs', () => {
  test('a response without attendance per guest falls back to status and names', () => {
    const nyc = map().rows.answers.filter((answer) => answer.wedding === 'nyc' && !answer.linksOnly);
    expect(Object.fromEntries(nyc.map((answer) => [answer.guestId, answer.attending]))).toEqual({
      [G.ana]: true, [G.ben]: false, [G.cleo]: true,
    });
  });

  test('links without a response become one marked submission, answering only the linked guests', () => {
    const result = map({
      edit: (tables) => {
        // Eva joins Dov's household, with no links of her own.
        const guest = (id: string) => tables['Guest List'].find(([key]) => key === id)![1];
        guest(G.dov)['Related Guests'] = [G.eva];
        guest(G.eva)['Related Guests'] = [G.dov];
      },
    });
    const [submission] = result.rows.submissions.filter((row) => row.notionPageId === null);
    expect(submission).toMatchObject({
      kind: 'import', status: 'Partial', payload: { source: 'Guest List › Events Attending', guests: [{ id: G.dov, eventIds: [E.dinner] }] },
    });
    const answered = result.rows.answers.filter((answer) => answer.replyKey === submission.replyKey);
    expect(answered.map((answer) => [answer.guestId, answer.attending, answer.eventIds])).toEqual([[G.dov, true, [E.dinner]]]);
    expect(kindsFor(result, G.dov)).toContain('links only');
  });

  test('Declined by hand is kept as the old status, reported, and not turned into an answer', () => {
    const result = map();
    expect(result.rows.guests.find((guest) => guest.id === G.eva)?.notionRsvpStatus).toBe('Declined');
    expect(result.rows.answers.filter((answer) => answer.guestId === G.eva)).toEqual([]);
    expect(kindsFor(result, G.eva)).toEqual(['declined by hand']);
  });

  test('every contradiction is reported and the response wins', () => {
    const result = map({
      edit: (tables) => {
        const guest = (id: string) => tables['Guest List'].find(([key]) => key === id)![1];
        guest(G.ana)['Events Attending'] = [E.dinner, E.ceremony];
        guest(G.ana)['Staying Sat Night'] = true;
        guest(G.ben).RSVP = 'Declined';
        guest(G.cleo)['Event Invitations'] = ['France'];
      },
    });
    expect(kindsFor(result, G.ana)).toEqual(expect.arrayContaining(['events', 'nights']));
    expect(kindsFor(result, G.ben)).toContain('status');
    expect(kindsFor(result, G.cleo)).toContain('not invited');
    expect(result.rows.answers.find((answer) => answer.guestId === G.ana && answer.wedding === 'nyc')?.eventIds.sort())
      .toEqual([E.dinner, E.dancing].sort());
  });
});

test.describe('budget formulas', () => {
  test('brackets, bed caps and assumptions are read from the formulas', () => {
    const { tiers, bedCaps, assumptions } = readBudgetConstants(sampleExport());
    expect(tiers.map((tier) => [tier.rule.match(/\((.+)\)/)![1], tier.minGuests, tier.amount])).toEqual([
      ['Friday', 0, 4650], ['Friday', 105, 5450],
      ['Saturday', 0, 3400], ['Saturday', 140, 3900], ['Saturday', 165, 4300],
      ['Sunday', 0, 1680], ['Sunday', 100, 2010],
    ]);
    expect(bedCaps).toEqual({ Friday: 92, Saturday: 120 });
    expect(assumptions).toEqual({ turnout: 0.75, nightlyRepayment: 75, franceNights: 1.2, otherNights: 2 });
  });

  test('a formula it cannot read, or two that disagree, stop the import', () => {
    expect(() => tiersFrom('r == "Staff tiers (Friday)", max(g, 5)')).toThrow(/Can't read/);
    const data = sampleExport();
    const column = data.databases['Wedding Expenses FRANCE'].schema.properties['Est Amount'];
    column.formula = { expression: column.formula!.expression.replace('5450', '5500') };
    expect(() => readBudgetConstants(data)).toThrow(/differ/);
  });
});

test('a table or column the importer does not know is refused', () => {
  const data = sampleExport();
  expect(unmappedColumns(data)).toEqual([]);
  data.databases['Guest List'].schema.properties['Shoe size'] = { type: 'number' };
  data.databases['New table'] = { schema: { id: uuid(999), title: words('New table'), properties: {} }, rows: [] };
  expect(unmappedColumns(data)).toEqual(['Column "Shoe size" of "Guest List" is not imported.', 'Table "New table" is not imported.']);
});

test.describe('page text', () => {
  const block = (id: number, type: string, value: object, children?: NotionBlock[]): NotionBlock => ({
    id: uuid(id), type, [type]: value, ...(children && { children }),
  });
  const render = (blocks: NotionBlock[]) => {
    const data = sampleExport();
    data.pages[G.eva].blocks = blocks;
    return blocksToMarkdown(blocks, indexBlocks(data));
  };

  test('headings, nested lists, links and tables survive as Markdown', () => {
    const { text, skipped } = render([
      block(201, 'heading_2', { rich_text: words('Plan') }),
      block(202, 'bulleted_list_item', { rich_text: words('One') }, [
        block(203, 'to_do', { rich_text: words('Nested'), checked: true }),
      ]),
      block(204, 'bulleted_list_item', { rich_text: [{ type: 'text', plain_text: 'site', href: 'https://example.com' }] }),
      block(205, 'table', {}, [block(206, 'table_row', { cells: [words('a'), words('b|c')] })]),
    ]);
    expect(text).toBe('## Plan\n\n- One\n  - [x] Nested\n- [site](https://example.com)\n\n|  |  |\n| --- | --- |\n| a | b\\|c |');
    expect(skipped).toEqual([]);
  });

  test('a synced copy reads its original, and a missing original is reported', () => {
    const original = block(211, 'synced_block', { synced_from: null }, [block(212, 'paragraph', { rich_text: words('Shared') })]);
    const copy = (id: number, from: number) => block(id, 'synced_block', { synced_from: { block_id: uuid(from) } });
    expect(render([original, copy(213, 211)]).text).toBe('Shared\n\nShared');
    expect(render([copy(214, 998)]).skipped).toHaveLength(1);
  });

  test('typed page text and the Notes column both reach notes', () => {
    const { rows } = map();
    expect(rows.guests.find((guest) => guest.id === G.dov)?.notes).toBe('Prefers a quiet table');
    expect(rows.days.find((day) => day.id === D.friday)?.notes).toContain('Dinner at 7');
  });
});

test('files are matched by content, never to a backup of the export', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'import-files-'));
  try {
    const [source, docs] = [join(folder, 'export'), join(folder, 'docs')];
    await mkdir(join(docs, 'Food'), { recursive: true });
    await mkdir(join(docs, 'Tech/notion-export-1'), { recursive: true });
    await mkdir(source);
    await writeFile(join(source, 'a.pdf'), 'menu');
    await writeFile(join(source, 'b.png'), 'flag');
    await writeFile(join(docs, 'Food/Renamed.pdf'), 'menu');
    await writeFile(join(docs, 'Food/Same size.pdf'), 'nope');
    await writeFile(join(docs, 'Tech/notion-export-1/b.png'), 'flag');
    const file = (name: string) => ({ name, path: name, bytes: 4, ownerId: uuid(74) });
    const matched = await matchFiles(source, [file('a.pdf'), file('b.png')], docs);
    expect(matched.map((item) => item.docsPath)).toEqual(['Food/Renamed.pdf', null]);
    expect(await missingPaths(docs, ['Food/Renamed.pdf', 'Food/Gone.pdf'])).toEqual(['Food/Gone.pdf']);
  } finally {
    await rm(folder, { recursive: true });
  }
});

test.describe('corrections file', () => {
  const withFile = (file: object) => mapExport(sampleExport(), [], { decidedOn: '2026-12-29', ...file });
  const answer = (value: object) => ({ guests: { [G.eva]: { answers: { nyc: value } } } });

  test('someone attending without a list of events goes to the Core ones', () => {
    const { rows } = withFile(answer({ attending: true, receivedVia: 'phone' }));
    expect(rows.answers.find((row) => row.guestId === G.eva)?.eventIds).toEqual([E.dinner]);
  });

  test('each household that changes is listed with who is in it', () => {
    const { corrected } = withFile({ guests: { [G.ben]: { household: G.dov } } });
    expect(corrected).toEqual([`${G.ben}: household changed. Leaves ${G.ana}, ${G.cleo}; joins ${G.dov}.`]);
  });

  test('what it settles is no longer up for decision, and is listed as applied', () => {
    const result = withFile(answer({ attending: false, receivedVia: 'text' }));
    expect(result.disagreements.filter((item) => item.guestId === G.eva && !item.settled)).toEqual([]);
    expect(result.corrected).toHaveLength(1);
  });

  for (const { name, file, message } of [
    { name: 'an unknown guest', file: { guests: { [uuid(998)]: {} } }, message: /not in the export/ },
    { name: 'a misspelt field', file: { guests: { [G.eva]: { invted: {} } } }, message: /unknown "invted"/ },
    { name: 'an answer without how it was received', file: answer({ attending: true }), message: /receivedVia/ },
    { name: 'an event of the other wedding', file: answer({ attending: true, receivedVia: 'phone', eventIds: [E.ceremony] }), message: /not an event/ },
    { name: 'events for someone not attending', file: answer({ attending: false, receivedVia: 'phone', eventIds: [E.dinner] }), message: /can't have events/ },
    { name: 'an unknown day', file: { nycExpenses: { add: { x: { name: 'X', day: 'Fryday' } } } }, message: /no days match/ },
    { name: 'merging days of different weddings', file: { days: { [D.nyc]: { mergeInto: D.friday, reason: 'x' } } }, message: /different weddings/ },
    { name: 'a chain of merged days', file: { days: { [D.friday]: { mergeInto: D.saturday, reason: 'x' }, [D.saturday]: { mergeInto: D.friday, reason: 'x' } } }, message: /being merged too/ },
    { name: 'a merged day without a reason', file: { days: { [D.friday]: { mergeInto: D.saturday, reason: ' ' } } }, message: /needs a reason/ },
    { name: 'a chain of moves', file: { guests: { [G.eva]: { household: G.dov }, [G.dov]: { household: G.ana } } }, message: /being moved too/ },
    { name: 'two guests moved to each other', file: { guests: { [G.eva]: { household: G.dov }, [G.dov]: { household: G.eva } } }, message: /being moved too/ },
    { name: 'moving in with someone removed', file: { guests: { [G.eva]: { household: G.dov }, [G.dov]: { remove: 'Twice' } } }, message: /who is removed/ },
    { name: 'a removed guest with an answer', file: { guests: { [G.eva]: { remove: 'Twice', answers: {} } } }, message: /can't also have/ },
    { name: 'a France expense', file: { nycExpenses: { change: { [uuid(63)]: { unitPrice: 1 } } } }, message: /not a New York expense/ },
    { name: 'an impossible date', file: { decidedOn: '2026-02-30' }, message: /must be a date/ },
  ]) {
    test(`${name} stops the import`, () => {
      expect(() => withFile(file)).toThrow(message);
    });
  }
});

test.describe('ID map', () => {
  const [ROW, PAGE] = [uuid(301), uuid(401)];
  const file = (part: object) => ({ days: {}, events: {}, guests: {}, responses: {}, ...part });

  test('page IDs become row IDs in keys, links and the JSON inside Details', () => {
    const map = readIdMap(file({ guests: { [ROW]: PAGE } }));
    const input = { [PAGE]: { relation: [{ id: PAGE }], details: JSON.stringify({ attendance: [{ guestId: PAGE }] }) }, other: G.ana };
    expect(withRowIds(input, map)).toEqual({
      [ROW]: { relation: [{ id: ROW }], details: JSON.stringify({ attendance: [{ guestId: ROW }] }) }, other: G.ana,
    });
    // Such as a corrections file that names the same guest both ways.
    expect(() => withRowIds({ [PAGE]: 1, [ROW]: 2 }, map)).toThrow(/appears twice/);
  });

  for (const { name, part, message } of [
    { name: 'one page for two rows', part: { guests: { [ROW]: PAGE, [uuid(302)]: PAGE } }, message: /recorded for two rows/ },
    { name: 'something that is not an ID', part: { guests: { [ROW]: 'Fay' } }, message: /not a pair of IDs/ },
    { name: 'an unknown table', part: { vendors: {} }, message: /expected exactly/ },
  ]) {
    test(`${name} is refused`, () => {
      expect(() => readIdMap(file(part))).toThrow(message);
    });
  }

  test('two pages for one row are refused', () => {
    const map = readIdMap(file({ guests: { [G.ana]: G.ben } }));
    expect(() => exportWithRowIds(sampleExport(), map)).toThrow(/two Notion pages/);
  });
});
