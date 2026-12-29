/** The tools that only look. */
import { and, asc, count, desc, eq, gte, isNull, max, notLike, sql, type SQL } from 'drizzle-orm';
import { z } from 'astro/zod';
import type { Tx } from '../../db/client';
import { admins, auditLog, estimateArchive, giftGuests, gifts, households, planningPages, rsvpSubmissions, tasks } from '../../db/schema';
import { calculateBudget } from '../budget';
import { loadBudget } from '../budget/load';
import { listDrafts } from '../guest-email';
import { normalize } from '../normalize';
import { TABLES, type Row, type TableName } from '../store/changes';
import type { EditableTable } from '../store/contract';
import { InvalidChangeError } from '../store/errors';
import { editableColumns } from '../store/records';
import { brief, contactOf, detail, headcounts, headsOf, invitedTo, loadPeople, namesOf, reading } from './people';
import { labelOf, labelsFor, shownValues, sqlName } from './rows';
import { clip, isoTime, readTool, type Tool } from './tool';

const id = z.guid();
export const wedding = z.enum(['nyc', 'france']);
const search = z.string().trim().min(2).max(100);
const page = {
  limit: z.int().min(1).max(100).default(50),
  offset: z.int().min(0).max(100_000).default(0),
};

const paged = <T>(rows: T[], { limit, offset }: { limit: number; offset: number }) => ({
  total: rows.length,
  ...(offset + limit < rows.length && { nextOffset: offset + limit }),
  rows: rows.slice(offset, offset + limit),
});

const money = (cents: number) => cents / 100;

/** Contact details come a few people at a time, never as a list of everyone. */
const MAX_CONTACTS = 25;

const findGuests = readTool({
  name: 'find_guests',
  title: 'Find guests',
  description:
    'Use this when you need guests by name, household, group or RSVP status, or need their IDs. Returns names, households and RSVP status for each wedding. Emails and postal addresses are left out unless includeContact is true, which works for at most 25 people chosen by ids or search.',
  input: z.strictObject({
    search: search.optional().describe('Part of a name, an alias or a group'),
    ids: z.array(id).min(1).max(100).optional(),
    wedding: wedding.optional().describe('Only people invited to this wedding'),
    status: z.enum(['attending', 'declined', 'awaiting reply', 'invitation withdrawn']).optional().describe('Needs wedding'),
    includeContact: z.boolean().default(false),
    ...page,
  }),
  async run(input) {
    if (input.status && !input.wedding) throw new InvalidChangeError('Choose a wedding to search by RSVP status.');
    if (input.includeContact && !input.search && !input.ids) {
      throw new InvalidChangeError('Contact details are only given for people chosen by ids or search.');
    }
    return reading(async (tx) => {
      const { all } = await loadPeople(tx);
      const words = input.search && normalize(input.search);
      const ids = input.ids && new Set(input.ids.map((one) => one.toLowerCase()));
      const found = all.filter((person) => {
        const { row, name, status } = person;
        if (ids && !ids.has(row.id)) return false;
        if (words && ![name, row.invitationTitle, ...row.aka, ...row.groups].some((text) => normalize(text).includes(words))) return false;
        if (input.wedding && status[input.wedding] === 'not invited') return false;
        if (input.status && status[input.wedding!] !== input.status) return false;
        // Staff aren't waited on, whatever their row says.
        return !(input.status === 'awaiting reply' && row.isStaff);
      });
      if (input.includeContact && found.length > MAX_CONTACTS) {
        throw new InvalidChangeError(`That matches ${found.length} people. Contact details are given for at most ${MAX_CONTACTS}.`);
      }
      return {
        data: paged(found.map((person) => ({ ...brief(person), ...(input.includeContact && { contact: contactOf(person) }) })), input),
      };
    });
  },
});

const getHousehold = readTool({
  name: 'get_household',
  title: 'Open a household',
  description:
    'Use this when you need everything about one household: each person, their answers, nights, dietary needs and notes, and every reply the household has sent. Emails and postal addresses are left out unless includeContact is true.',
  input: z.strictObject({ householdId: id, includeContact: z.boolean().default(false) }),
  async run({ householdId, includeContact }) {
    return reading(async (tx) => {
      const [household] = await tx.select().from(households).where(and(eq(households.id, householdId), isNull(households.removedAt)));
      const people = await loadPeople(tx);
      const members = people.all.filter((person) => person.row.householdId === household?.id);
      if (!household || members.length === 0) throw new InvalidChangeError('That household does not exist.');
      const replies = await tx
        .select()
        .from(rsvpSubmissions)
        .where(eq(rsvpSubmissions.householdId, household.id))
        .orderBy(desc(rsvpSubmissions.submittedAt))
        .limit(20);
      return {
        data: {
          id: household.id,
          label: household.label,
          notes: household.notes,
          updatedAt: household.updatedAt.toISOString(),
          members: members.map((person) => ({ ...detail(person, people.events), ...(includeContact && { contact: contactOf(person) }) })),
          replies: replies.map((row) => ({
            id: row.id,
            wedding: row.wedding,
            kind: row.kind,
            receivedVia: row.receivedVia,
            submittedAt: row.submittedAt.toISOString(),
            status: row.status,
            notes: row.notes,
            guestWrote: { guestsAttending: row.guestsAttending, dietary: row.dietary, message: row.message, details: row.details },
          })),
        },
      };
    });
  },
});

const rsvpSummary = readTool({
  name: 'rsvp_summary',
  title: 'RSVP summary',
  description:
    'Use this when you need the overall RSVP numbers for one wedding: invited, attending, declined and awaiting, with adults, children and babies. Staff and test guests are never counted.',
  input: z.strictObject({ wedding }),
  async run({ wedding }) {
    return reading(async (tx) => {
      const { guests: people } = await loadPeople(tx);
      const invited = people.filter((person) => invitedTo(person, wedding));
      const where = (status: string) => invited.filter((person) => person.status[wedding] === status);
      const awaiting = where('awaiting reply');
      const coming = where('attending');
      return {
        data: {
          wedding,
          invited: headsOf(invited),
          attending: headsOf(coming),
          declined: headsOf(where('declined')),
          awaitingReply: { ...headsOf(awaiting), households: new Set(awaiting.map((person) => person.row.householdId)).size },
          ...(wedding === 'france' && {
            staying: {
              friday: coming.filter((person) => person.facts.stayingFriday).length,
              saturday: coming.filter((person) => person.facts.stayingSaturday).length,
            },
          }),
        },
      };
    });
  },
});

const awaitingReply = readTool({
  name: 'list_awaiting_reply',
  title: 'Who has not replied',
  description: 'Use this when you need the people who have not answered for one wedding, grouped by household. Staff and test guests are never listed.',
  input: z.strictObject({ wedding, ...page }),
  async run({ wedding, ...range }) {
    return reading(async (tx) => {
      const { guests: people } = await loadPeople(tx);
      const waiting = people.filter((person) => person.status[wedding] === 'awaiting reply');
      const groups = [...Map.groupBy(waiting, (person) => person.row.householdId)].map(([householdId, members]) => ({
        householdId,
        people: members.map((person) => ({
          id: person.row.id,
          name: person.name,
          hasEmail: Boolean(person.row.email),
          invitationMail: wedding === 'nyc' ? person.row.mailStatusNyc : person.row.mailStatusFrance,
        })),
      }));
      return { data: { wedding, people: waiting.length, households: paged(groups, range) } };
    });
  },
});

const headcount = readTool({
  name: 'event_headcount',
  title: 'Headcount by event',
  description:
    'Use this when you need how many people are coming to each event of a wedding, or its event IDs, dates and times. Also gives each day’s confirmed, awaiting and housed guests. Staff and test guests are never counted.',
  input: z.strictObject({ wedding }),
  async run({ wedding }) {
    return reading(async (tx) => {
      const { events, input } = await loadPeople(tx);
      const { counts, problem } = headcounts(input);
      return {
        data: {
          wedding,
          events: events.filter((event) => event.wedding === wedding).map((event) => ({
            id: event.id,
            name: event.name,
            type: event.type,
            date: event.date,
            time: event.time,
            shownOnWebsite: event.showOnWebsite,
            attending: counts.events.get(event.id),
          })),
          days: input.days.filter((day) => day.wedding === wedding).map((day) => {
            const { dayId: _, estimated, housed, ...heads } = counts.days.get(day.id)!;
            const { estimated: estimatedBeds, ...beds } = housed;
            return {
              id: day.id,
              name: day.name,
              date: day.date,
              ...heads,
              housed: beds,
              ...(!problem && { estimated, estimatedBeds }),
            };
          }),
          ...(problem && { warning: `No estimates: ${problem}` }),
        },
      };
    });
  },
});

const getBudget = readTool({
  name: 'get_budget',
  title: 'Budget',
  description:
    'Use this when you need the budget of one wedding: totals, categories and vendors, and every expense line if lines is true. New York is in US dollars and France in euros, so the two can’t be added together.',
  input: z.strictObject({ wedding, lines: z.boolean().default(false) }),
  async run({ wedding, lines }) {
    return reading(async (tx) => {
      const input = await loadBudget(tx);
      const budget = calculateBudget(input);
      const result = budget[wedding];
      const totals = (from: typeof result.overview) => ({
        projected: money(from.projectedCents),
        confirmedOnly: money(from.confirmedCents),
        estimate: money(from.estimateCents),
        paid: money(from.paidCents),
        balance: money(from.balanceCents),
      });
      const nameOf = (list: { id: string; name: string }[], one: string | null) => list.find((row) => row.id === one)?.name ?? null;
      return {
        data: {
          wedding,
          currency: result.currency,
          totals: totals(result.overview),
          categories: input.categories.map((category) => {
            const own = result.categories.get(category.id)!;
            return {
              id: category.id,
              name: category.name,
              budget: own.budgetCents === null ? null : money(own.budgetCents),
              level: own.level,
              ...totals(own),
            };
          }),
          vendors: input.vendors.filter((vendor) => vendor.wedding === wedding).map((vendor) => {
            const own = result.vendors.get(vendor.id)!;
            return { id: vendor.id, name: vendor.name, billed: money(own.billedCents), paid: money(own.paidCents), balance: money(own.balanceCents) };
          }),
          ...(lines && {
            expenses: input.expenses.filter((expense) => expense.wedding === wedding).map((expense) => {
              const own = result.expenses.get(expense.id)!;
              return {
                id: expense.id,
                name: expense.name,
                category: nameOf(input.categories, expense.categoryId),
                vendor: nameOf(input.vendors, expense.vendorId),
                excluded: expense.excluded,
                projected: money(own.projected.cents),
                confirmedOnly: money(own.confirmed.cents),
                estimate: money(own.estimate.cents),
                paid: money(own.paidCents),
                balance: money(own.balanceCents),
              };
            }),
          }),
        },
      };
    });
  },
});

const listTasks = readTool({
  name: 'list_tasks',
  title: 'Tasks',
  description: 'Use this when you need the wedding to-do list, soonest first. Tasks marked Done are left out unless you ask for that status.',
  input: z.strictObject({
    status: z.enum(tasks.status.enumValues).optional(),
    wedding: wedding.optional(),
    who: z.string().trim().min(1).max(100).optional().describe('A name from the task’s "who" list'),
    dueBy: z.iso.date().optional().describe('YYYY-MM-DD'),
    ...page,
  }),
  async run(input) {
    return reading(async (tx) => {
      const rows = await tx.select().from(tasks).where(isNull(tasks.removedAt)).orderBy(sql`${tasks.date} asc nulls last`, asc(tasks.name));
      const kept = rows.filter(
        (row) =>
          (input.status ? row.status === input.status : row.status !== 'Done') &&
          (!input.wedding || row.wedding === input.wedding) &&
          (!input.who || row.who.some((one) => normalize(one).includes(normalize(input.who!)))) &&
          (!input.dueBy || (row.date !== null && row.date <= input.dueBy))
      );
      const shown = kept.map(({ createdAt: _created, removedAt: _removed, updatedAt, ...row }) => ({ ...row, updatedAt: updatedAt.toISOString() }));
      return { data: paged(shown, input) };
    });
  },
});

const listGifts = readTool({
  name: 'list_gifts',
  title: 'Gifts',
  description: 'Use this when you need gifts, who gave them, or which still need a thank-you.',
  input: z.strictObject({
    search: search.optional().describe('Part of the gift or of a giver’s name'),
    thankYouStatus: z.string().trim().min(1).max(100).optional().describe('Exactly as written on the gift'),
    ...page,
  }),
  async run(input) {
    return reading(async (tx) => {
      const rows = await tx.select().from(gifts).where(isNull(gifts.removedAt)).orderBy(sql`${gifts.receivedDate} desc nulls last`, asc(gifts.name));
      const links = await tx.select().from(giftGuests).where(isNull(giftGuests.removedAt));
      const names = await namesOf(tx, links.map((link) => link.guestId));
      const givers = Map.groupBy(links, (link) => link.giftId);
      const shown = rows.map(({ guestNote, createdAt: _created, removedAt: _removed, updatedAt, ...row }) => ({
        ...row,
        from: (givers.get(row.id) ?? []).flatMap((link) => (names.has(link.guestId) ? [{ id: link.guestId, name: names.get(link.guestId)! }] : [])),
        guestWrote: { note: guestNote },
        updatedAt: updatedAt.toISOString(),
      }));
      const words = input.search && normalize(input.search);
      const kept = shown.filter(
        (row) =>
          (!words || [row.name, ...row.from.map((one) => one.name)].some((text) => normalize(text).includes(words))) &&
          (!input.thankYouStatus || row.thankYouStatus === input.thankYouStatus)
      );
      return { data: paged(kept, input) };
    });
  },
});

/** Everything editable that has no read tool of its own. */
export const RECORD_TABLES = [
  'events', 'days', 'expenses', 'vendors', 'payments', 'budgetCategories', 'priceTiers', 'budgetAssumptions',
  'itineraryItems', 'planningPages', 'fileLinks', 'seatingTables', 'seats',
] as const satisfies readonly EditableTable[];

const listRecords = readTool({
  name: 'list_records',
  title: 'Planning records',
  description:
    'Use this when you need the stored rows behind the plans: events, days, expenses, vendors, payments, itinerary items, planning page titles, file entries, prices or seating, with the IDs and updatedAt that changes need. File entries give a name, path and link, never the file itself.',
  input: z.strictObject({
    table: z.enum(RECORD_TABLES),
    search: search.optional().describe('Part of the row’s name or title'),
    wedding: wedding.optional().describe('Only for tables that have a wedding'),
    ...page,
  }),
  async run(input) {
    return reading(async (tx) => {
      const name = sqlName(input.table);
      const { table, removable } = TABLES[name];
      const columns = editableColumns(input.table);
      if (input.wedding && !columns.includes('wedding')) throw new InvalidChangeError('Those rows are not split by wedding.');
      const rows = (await tx.select().from(table)) as Row[];
      const words = input.search && normalize(input.search);
      const kept = rows
        .filter(
          (row) =>
            !(removable && row.removedAt) &&
            (!input.wedding || row.wedding === input.wedding) &&
            (!words || normalize(labelOf(name, row)).includes(words))
        )
        .sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0) || labelOf(name, a).localeCompare(labelOf(name, b)));
      const shown = kept.map((row) => ({
        ...(row.id !== undefined ? { id: row.id } : { id: row.key }),
        // Page bodies are long. read_notes opens one.
        ...Object.fromEntries(columns.filter((column) => column !== 'body').map((column) => [column, row[column]])),
        updatedAt: isoTime(row.updatedAt as Date),
      }));
      return { data: { table: input.table, ...paged(shown, input) } };
    });
  },
});

/** Where `notes` can be searched, beyond the ordinary tables. */
const around = (text: string, words: string): string => {
  const at = text.toLowerCase().indexOf(words.toLowerCase());
  return `${at > 150 ? '…' : ''}${text.slice(Math.max(0, at - 150), at + words.length + 150)}${at + words.length + 150 < text.length ? '…' : ''}`;
};

const readNotes = readTool({
  name: 'read_notes',
  title: 'Notes and planning pages',
  description:
    'Use this when you need Sam and Margaux’s own notes. With pageId, returns one planning page in full. With search, returns matching passages from planning pages and from the notes on every kind of record. With neither, lists the planning pages.',
  input: z.strictObject({ pageId: id.optional(), search: search.optional() }),
  async run({ pageId, search }) {
    if (pageId && search) throw new InvalidChangeError('Give a pageId or a search, not both.');
    return reading(async (tx) => {
      if (pageId) {
        const [row] = await tx.select().from(planningPages).where(and(eq(planningPages.id, pageId), isNull(planningPages.removedAt)));
        if (!row) throw new InvalidChangeError('That page does not exist.');
        return { data: { id: row.id, parentId: row.parentId, title: row.title, body: row.body, notes: row.notes, updatedAt: row.updatedAt.toISOString() } };
      }
      if (search) return { data: await searchNotes(tx, search) };
      const pages = await tx.select().from(planningPages).where(isNull(planningPages.removedAt)).orderBy(asc(planningPages.sortOrder), asc(planningPages.title));
      return { data: { pages: pages.map((row) => ({ id: row.id, parentId: row.parentId, title: row.title, characters: row.body.length })) } };
    });
  },
});

const MAX_MATCHES = 50;

async function searchNotes(tx: Tx, words: string) {
  const has = (column: SQL | (typeof planningPages)['body']) => sql`position(lower(${words}) in lower(${column})) > 0`;
  const matches: { table: string; id: string; label: string; field: string; text: string }[] = [];
  const pages = await tx.select().from(planningPages).where(and(isNull(planningPages.removedAt), has(planningPages.body)));
  for (const row of pages) matches.push({ table: 'planning_pages', id: row.id, label: row.title, field: 'body', text: around(row.body, words) });
  for (const [name, { table, keys, removable }] of Object.entries(TABLES) as [TableName, (typeof TABLES)[TableName]][]) {
    const rows = (await tx.select().from(table).where(sql`position(lower(${words}) in lower(notes)) > 0`)) as Row[];
    const found = rows.filter((row) => !(removable && row.removedAt));
    const keyOf = (row: Row) => keys.map((key) => String(row[key])).join(':');
    const labels = await labelsFor(tx, found.map((row) => ({ tableName: name, rowKey: keyOf(row) })));
    for (const row of found) {
      matches.push({ table: name, id: keyOf(row), label: labels.get(`${name}|${keyOf(row)}`) ?? '', field: 'notes', text: around(row.notes as string, words) });
    }
  }
  const replies = await tx.select().from(rsvpSubmissions).where(has(sql`${rsvpSubmissions.notes}`));
  for (const row of replies) matches.push({ table: 'rsvp_submissions', id: row.id, label: `${row.wedding} reply`, field: 'notes', text: around(row.notes, words) });
  const archive = await tx.select().from(estimateArchive).where(has(sql`${estimateArchive.notes}`));
  for (const row of archive) matches.push({ table: 'estimate_archive', id: row.id, label: row.name, field: 'notes', text: around(row.notes, words) });
  return { total: matches.length, matches: matches.slice(0, MAX_MATCHES) };
}

const ROWS_PER_CHANGE = 20;

const getHistory = readTool({
  name: 'get_history',
  title: 'History',
  description:
    'Use this when you need who changed what and when, or the batchId that undo_change needs. Newest first. Give rowId to see one guest’s or one record’s history. Sign-in and access history is not available here.',
  input: z.strictObject({
    rowId: id.optional().describe('A guest, household, event or other record'),
    batchId: id.optional(),
    since: z.iso.date().optional().describe('YYYY-MM-DD'),
    includeContact: z.boolean().default(false).describe('Show emails and addresses in the values. Needs rowId or batchId'),
    limit: z.int().min(1).max(25).default(10),
    offset: z.int().min(0).max(100_000).default(0),
  }),
  async run({ rowId, batchId, since, includeContact, limit, offset }) {
    if (includeContact && !rowId && !batchId) throw new InvalidChangeError('Contact details are only given for one rowId or batchId.');
    return reading(async (tx) => {
      const visible = notLike(auditLog.action, 'access.%');
      const newest = max(auditLog.id);
      const batches = await tx
        .select({ batchId: auditLog.batchId, newest, rows: count() })
        .from(auditLog)
        .where(
          and(
            visible,
            batchId ? eq(auditLog.batchId, batchId) : undefined,
            since ? gte(auditLog.at, new Date(since)) : undefined,
            // Answers are keyed guest:wedding, so match the first part too.
            rowId ? sql`split_part(${auditLog.rowKey}, ':', 1) = ${rowId.toLowerCase()}` : undefined
          )
        )
        .groupBy(auditLog.batchId)
        .orderBy(desc(newest))
        .limit(limit + 1)
        .offset(offset);
      const changes = [];
      for (const batch of batches.slice(0, limit)) {
        const entries = await tx
          .select()
          .from(auditLog)
          .where(and(visible, eq(auditLog.batchId, batch.batchId)))
          .orderBy(asc(auditLog.id))
          .limit(ROWS_PER_CHANGE);
        const [first] = entries;
        const labels = await labelsFor(tx, entries);
        const [admin] = first.adminId ? await tx.select({ name: admins.name }).from(admins).where(eq(admins.id, first.adminId)) : [];
        const guest = first.guestId ? (await namesOf(tx, [first.guestId])).get(first.guestId) : undefined;
        const [{ total }] = await tx.select({ total: count() }).from(auditLog).where(eq(auditLog.batchId, batch.batchId));
        changes.push({
          batchId: batch.batchId,
          at: first.at.toISOString(),
          by: admin?.name ?? guest ?? null,
          through: first.channel,
          action: first.action,
          ...(first.undoesBatchId && { undoes: first.undoesBatchId }),
          rowsChanged: total,
          rows: entries.map((entry) => ({
            table: entry.tableName,
            id: entry.rowKey,
            label: labels.get(`${entry.tableName}|${entry.rowKey}`) ?? '',
            before: shownValues(entry.before, includeContact, 300),
            after: shownValues(entry.after, includeContact, 300),
          })),
        });
      }
      return { data: { changes, ...(batches.length > limit && { nextOffset: offset + limit }) } };
    });
  },
});

const listEmailDrafts = readTool({
  name: 'list_email_drafts',
  title: 'Guest emails',
  description: 'Use this when you need the guest emails that have been written, their text, and whether each has been tested, approved or sent.',
  input: z.strictObject({}),
  async run(_input, { site }) {
    const drafts = await listDrafts();
    return {
      data: {
        drafts: drafts.map(({ createdAt, body, ...draft }) => ({
          ...draft,
          body: clip(body, 2000),
          createdAt: createdAt.toISOString(),
          approvalPage: `${site.origin}/admin/email/${draft.id}`,
        })),
      },
    };
  },
});

export const READ_TOOLS: Tool[] = [
  findGuests, getHousehold, rsvpSummary, awaitingReply, headcount, getBudget, listTasks, listGifts, listRecords,
  readNotes, getHistory, listEmailDrafts,
];
