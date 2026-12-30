/**
 * Create, edit and hide rows, for the list-and-edit screens and MCP.
 *
 * `COLUMNS` is the whole of what can be changed. Input names are looked up in it
 * and never reach SQL, and each value is checked by its column's own rule. A
 * column missing here is missing on purpose: household membership, invitations
 * and answers change only through `guestActions` and `submitRSVP`.
 */
import { and, arrayContains, count, eq, isNull } from 'drizzle-orm';
import type { Tx } from '../../db/client';
import {
  ADDRESS_CHECKS,
  COUNTRIES,
  events,
  expenses,
  FILE_LINK_OWNERS,
  guests,
  MAIL_STATUSES,
  FRENCH_STATUSES,
  payments,
  planningPages,
  PRICING_RULES,
} from '../../db/schema';
import { GUEST_KINDS, oneKind } from '../guest-kind';
import { preserveFormerName } from '../guest-name';
import { isUuid, lockRow, runBatch, TABLES, type ChangeBatch, type Row, type TableName } from './changes';
import type { Actor, ChangeResult, EditableTable, RecordStore, RowEdit, Wedding } from './contract';
import { InvalidChangeError, StaleChangeError } from './errors';
import { newGroups } from './flags';
import { refuseOver } from './over';
import { addText, settleText } from './site-text';
import { fullName, WEDDINGS } from './snapshot';

interface Column {
  /** Returns the value to store, or throws. */
  parse(value: unknown): unknown;
  /** Must be given when creating. */
  required?: true;
  /** Only when creating. */
  createOnly?: true;
  /** Set by a screen that does more than edit the column, so it has no field and assistants aren't told of it. */
  hidden?: true;
  /** Holds the ID of a row in this table. */
  refers?: TableName;
}

const fail = (message: string): never => {
  throw new InvalidChangeError(message);
};

const MAX_TEXT = 100_000;
const asText = (value: unknown): string => {
  if (typeof value !== 'string') return fail('must be text');
  if (value.length > MAX_TEXT) return fail('is too long');
  // Postgres can't store it.
  if (value.includes('\0')) return fail('contains an invalid character');
  return value;
};

/** Empty means empty: null in the database. */
const optional = (parse: (value: unknown) => unknown): Column => ({
  parse: (value) => (value === null || value === '' ? null : parse(value)),
});
const text = optional(asText);
/** May be empty, never null. */
const words: Column = { parse: (value) => (value === null ? '' : asText(value)) };
const required: Column = {
  required: true,
  parse: (value) => asText(value).trim() || fail("can't be empty"),
};
const bool: Column = { parse: (value) => (typeof value === 'boolean' ? value : fail('must be true or false')) };
const wholeNumber = (value: unknown) =>
  Number.isInteger(value) && Math.abs(value as number) < 2 ** 31 ? value : fail('must be a whole number');
const countUp = (value: unknown) => ((wholeNumber(value) as number) >= 0 ? value : fail("can't be negative"));
const amount = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 1e10) return fail('must be a number');
  // Refused, not rounded: a silently changed price would never be noticed.
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-4) return fail('can have at most two decimals');
  return value;
};
const paidBack = (value: unknown) => ((amount(value) as number) >= 0 ? value : fail("can't be negative"));
const day = (value: unknown) => {
  const written = asText(value);
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(written) &&
    !Number.isNaN(Date.parse(written)) &&
    new Date(written).toISOString().startsWith(written);
  return valid ? written : fail('must be a date like 2027-05-29');
};
const link = (value: unknown) => {
  const written = asText(value).trim();
  return URL.canParse(written) && ['http:', 'https:'].includes(new URL(written).protocol)
    ? written
    : fail('must be a web address starting with https://');
};
const email = (value: unknown) => {
  const written = asText(value).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(written) ? written : fail('must be an email address');
};
const oneOf = (options: readonly string[]) => (value: unknown) =>
  options.includes(value as string) ? value : fail(`must be one of: ${options.join(', ')}`);
const list = (parse: (value: unknown) => unknown = asText): Column => ({
  parse: (value) => {
    if (!Array.isArray(value)) return fail('must be a list');
    return [...new Set(value.map((item) => (typeof item === 'string' ? item.trim() : item)).filter((item) => item !== ''))].map(parse);
  },
});
const id = (value: unknown) => (isUuid(value) ? value.toLowerCase() : fail('must be the ID of a row'));
const must = (parse: (value: unknown) => unknown): Column => ({ required: true, parse });
const ref = (refers: TableName): Column => ({ ...optional(id), refers });
const mustRef = (refers: TableName): Column => ({ ...must(id), refers });

const wedding = oneOf(WEDDINGS);
const notes = words;
const sortOrder: Column = { parse: wholeNumber };

interface Editable {
  table: TableName;
  /** What one row is called in messages. */
  noun: string;
  columns: Record<string, Column>;
  /** False for rows the code depends on, such as budget assumptions. */
  canCreate?: false;
}

const COLUMNS: Record<EditableTable, Editable> = {
  guests: {
    table: 'guests',
    noun: 'guest',
    columns: {
      firstName: required, lastName: words, invitationTitle: words, aka: list(),
      groups: list(), email: optional(email), country: optional(oneOf(COUNTRIES)), car: text,
      dietary: text, isPlusOne: bool, isChild: bool, isBaby: bool, isStaff: bool,
      mailStatusNyc: { parse: oneOf(MAIL_STATUSES) }, mailStatusFrance: { parse: oneOf(MAIL_STATUSES) },
      thankYouSentNyc: bool, thankYouSentFrance: bool, giftFor: list(wedding), notes,
      roomPaid: optional(paidBack), roomPaidOn: optional(day),
      // Where a new guest starts. Afterwards these belong to `guestActions`.
      householdId: { ...ref('households'), createOnly: true },
      invitedNyc: { ...bool, createOnly: true }, invitedFrance: { ...bool, createOnly: true },
    },
  },
  households: {
    table: 'households',
    noun: 'household',
    columns: {
      label: words, envelopeNames: list(), mailingAddress: text, apartment: text,
      addressChecked: { ...optional(oneOf(ADDRESS_CHECKS)), hidden: true }, notes,
    },
  },
  events: {
    table: 'events',
    noun: 'event',
    columns: {
      // Moving an event to the other wedding would carry its answers along.
      wedding: { ...must(wedding), createOnly: true },
      type: { parse: oneOf(['Core', 'Optional']) }, dayId: ref('days'), name: required, nameFr: text,
      date: optional(day), time: text, timeFr: text, startTime: text, duration: text, location: text,
      locationFr: text, description: text, descriptionFr: text, showOnWebsite: bool, notes,
    },
  },
  days: {
    table: 'days',
    noun: 'day',
    columns: { wedding: must(wedding), name: required, date: optional(day), status: text, bedCap: optional(countUp), sortOrder, notes },
  },
  budgetCategories: {
    table: 'budget_categories',
    noun: 'category',
    columns: { name: required, franceBudget: optional(amount), sortOrder, notes },
  },
  expenses: {
    table: 'expenses',
    noun: 'expense',
    columns: {
      wedding: must(wedding), name: required, categoryId: ref('budget_categories'), vendorId: ref('vendors'),
      dayId: ref('days'), status: { parse: required.parse }, unitPrice: optional(amount), contractQty: optional(amount),
      perGuestPrice: bool, adultOnly: bool, childOnly: bool, excluded: bool,
      pricingRule: optional(oneOf(PRICING_RULES)), paidDirectly: optional(amount), dueDate: optional(day),
      foodSelections: list(), notes,
    },
  },
  vendors: { table: 'vendors', noun: 'vendor', columns: { wedding: must(wedding), name: required, contact: text, notes } },
  payments: {
    table: 'payments',
    noun: 'payment',
    columns: { vendorId: mustRef('vendors'), title: required, amount: must(amount), paidOn: optional(day), method: text, notes },
  },
  priceTiers: {
    table: 'price_tiers',
    noun: 'price tier',
    columns: { rule: must(oneOf(PRICING_RULES)), minGuests: must(countUp), amount: must(amount), notes },
  },
  budgetAssumptions: {
    table: 'budget_assumptions',
    noun: 'assumption',
    canCreate: false,
    columns: {
      value: { parse: (value) => (typeof value === 'number' && Number.isFinite(value) ? value : fail('must be a number')) },
      label: required, notes,
    },
  },
  siteText: {
    table: 'site_text',
    noun: 'text',
    canCreate: false,
    columns: { en: words, fr: words, frenchStatus: { parse: oneOf(FRENCH_STATUSES) }, notes },
  },
  planningPages: {
    table: 'planning_pages',
    noun: 'page',
    columns: { parentId: ref('planning_pages'), title: required, body: words, sortOrder, notes },
  },
  fileLinks: {
    table: 'file_links',
    noun: 'file entry',
    columns: { ownerTable: must(oneOf(FILE_LINK_OWNERS)), ownerId: must(id), name: required, path: text, url: optional(link), notes },
  },
  gifts: {
    table: 'gifts',
    noun: 'gift',
    columns: {
      name: required, recordType: text, source: text, receivedDate: optional(day), amount: optional(amount),
      deliveryStatus: text, itemUrl: optional(link), guestNote: text, thankYouStatus: text, thankYouLanguage: text,
      acknowledgement: text, notes,
    },
  },
  seatingTables: {
    table: 'seating_tables',
    noun: 'table',
    columns: { wedding: optional(wedding), name: required, capacity: optional(countUp), sortOrder, notes },
  },
  seats: {
    table: 'seats',
    noun: 'seat',
    columns: { tableId: mustRef('seating_tables'), guestId: ref('guests'), position: optional(wholeNumber), notes },
  },
};

/** Names and login aliases decide who can sign in, so they are changed one guest at a time. */
const NEVER_IN_BULK = new Set(['firstName', 'lastName', 'invitationTitle', 'aka', 'envelopeNames']);

function editable(table: EditableTable): Editable {
  if (!Object.hasOwn(COLUMNS, table)) throw new InvalidChangeError("That table can't be edited.");
  return COLUMNS[table];
}

/** The columns each table accepts, for building forms and tool descriptions. */
export const editableColumns = (table: EditableTable): string[] => 
  Object.entries(editable(table).columns).flatMap(([name, { hidden }]) => (hidden ? [] : [name]));

function parseValues({ columns }: Editable, values: Record<string, unknown>, creating: boolean): Row {
  const parsed: Row = {};
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const column = Object.hasOwn(columns, name) ? columns[name] : undefined;
    if (!column) throw new InvalidChangeError(`"${name}" can't be edited.`);
    if (column.createOnly && !creating) throw new InvalidChangeError(`"${name}" can't be changed here.`);
    try {
      parsed[name] = column.parse(value);
    } catch (error) {
      if (error instanceof InvalidChangeError) throw new InvalidChangeError(`"${name}" ${error.message}.`);
      throw error;
    }
  }
  for (const [name, column] of Object.entries(columns)) {
    if (creating && column.required && !(name in parsed)) throw new InvalidChangeError(`"${name}" is needed.`);
  }
  if (!creating && Object.keys(parsed).length === 0) throw new InvalidChangeError('Nothing to change.');
  const kinds = GUEST_KINDS.filter((kind) => parsed[kind] === true);
  if (kinds.length > 1) throw new InvalidChangeError('Someone can be only one of: plus-one, child, baby, or working the wedding.');
  // Choosing one replaces whatever they were before.
  if (kinds.length === 1) Object.assign(parsed, oneKind(parsed));
  return parsed;
}

async function requireRow(tx: Tx, table: TableName, key: string, noun: string): Promise<Row> {
  const uuidKey = TABLES[table].keys[0] !== 'key';
  const row = typeof key === 'string' && (!uuidKey || isUuid(key)) ? await lockRow(tx, table, key) : null;
  if (!row) throw new InvalidChangeError(`That ${noun} doesn't exist.`);
  return row;
}

async function requireVisible(tx: Tx, table: TableName, key: string, noun: string): Promise<Row> {
  const row = await requireRow(tx, table, key, noun);
  if (row.removedAt) throw new InvalidChangeError(`That ${noun} has been removed. Restore it first.`);
  return row;
}

/** Rules that involve more than one value. `row` is the row as it will be. */
async function checkRow(tx: Tx, spec: Editable, changed: Row, row: Row): Promise<void> {
  for (const [name, value] of Object.entries(changed)) {
    const refers = spec.columns[name]?.refers;
    if (refers && value !== null) await requireVisible(tx, refers, value as string, 'linked row');
  }
  if (spec.table === 'guests' && changed.groups && !newGroups()) {
    for (const group of changed.groups as string[]) {
      const [known] = await tx.select({ id: guests.id }).from(guests).where(and(arrayContains(guests.groups, [group]), isNull(guests.removedAt))).limit(1);
      if (!known) throw new InvalidChangeError(`There is no group called "${group}", and adding new groups is turned off.`);
    }
  }
  if (spec.table === 'file_links') {
    if (!row.path && !row.url) throw new InvalidChangeError('A file entry needs a path or a link.');
    if ('ownerTable' in changed || 'ownerId' in changed) {
      const owner = row.ownerTable as string;
      await requireVisible(tx, owner as TableName, row.ownerId as string, 'linked row');
    }
  }
  if (spec.table === 'planning_pages' && changed.parentId) {
    const seen = new Set([row.id]);
    for (let parent = changed.parentId as string | null; parent; ) {
      if (seen.has(parent)) throw new InvalidChangeError("A page can't be inside itself.");
      seen.add(parent);
      const [above] = await tx.select({ parentId: planningPages.parentId }).from(planningPages).where(eq(planningPages.id, parent));
      parent = above?.parentId ?? null;
    }
  }
}

const requireFresh = (row: Row, expected?: Date): void => {
  if (expected && (row.updatedAt as Date).getTime() !== expected.getTime()) throw new StaleChangeError();
};

/** Changes one locked row, with the same care for old names as the RSVP form. */
async function updateRow(batch: ChangeBatch, spec: Editable, current: Row, values: Row): Promise<string[]> {
  const patch = spec.table === 'site_text' ? settleText(current, values) : { ...values };
  const warnings: string[] = [];
  if (patch.roomPaid === null) patch.roomPaidOn = null;
  const next = { ...current, ...patch };
  await checkRow(batch.tx, spec, values, next);
  if (spec.table === 'guests') {
    type Named = Parameters<typeof fullName>[0];
    const before = fullName(current as Named);
    if (before !== fullName(next as Named)) {
      const aka = preserveFormerName(before, next.aka as string[]);
      if (aka) {
        patch.aka = aka.split('\n');
        warnings.push(`Kept "${before}" in Also Known As, so they can still log in with it.`);
      }
    }
  }
  await batch.update(spec.table, current, patch);
  return warnings;
}

const pgCode = (error: unknown): unknown =>
  (error as { code?: unknown })?.code ?? (error as { cause?: { code?: unknown } })?.cause?.code;

async function change(
  actor: Actor,
  action: string,
  work: (batch: ChangeBatch) => Promise<string[]>
): Promise<ChangeResult> {
  try {
    const { value: warnings, ...result } = await runBatch(actor, action, work);
    return { ...result, warnings };
  } catch (error) {
    if (pgCode(error) === '23505') throw new InvalidChangeError('There is already a row like that.');
    throw error;
  }
}

async function create(table: EditableTable, values: Record<string, unknown>, actor: Actor) {
  const spec = editable(table);
  if (spec.canCreate === false) throw new InvalidChangeError(`A new ${spec.noun} can't be added.`);
  const parsed = parseValues(spec, values, true);
  let created = '';
  const result = await change(actor, `${spec.table}.create`, async (batch) => {
    await checkRow(batch.tx, spec, parsed, parsed);
    if (spec.table === 'guests') await refuseOver(batch.tx, [parsed.invitedNyc && 'nyc', parsed.invitedFrance && 'france'].filter(Boolean) as Wedding[]);
    if (spec.table === 'guests' && !parsed.householdId) {
      parsed.householdId = (await batch.insert('households', {})).id;
    }
    created = (await batch.insert(spec.table, parsed)).id as string;
    return [];
  });
  return { ...result, id: created };
}

async function update(
  table: EditableTable,
  key: string,
  values: Record<string, unknown>,
  actor: Actor,
  expectedUpdatedAt?: Date
): Promise<ChangeResult> {
  const spec = editable(table);
  const parsed = parseValues(spec, values, false);
  return change(actor, `${spec.table}.update`, async (batch) => {
    if (spec.table === 'site_text') await addText(batch.tx, key);
    const row = await requireVisible(batch.tx, spec.table, key, spec.noun);
    requireFresh(row, expectedUpdatedAt);
    return updateRow(batch, spec, row, parsed);
  });
}

async function updateMany(
  table: EditableTable,
  keys: string[],
  values: Record<string, unknown>,
  actor: Actor
): Promise<ChangeResult> {
  if (!Array.isArray(keys)) throw new InvalidChangeError('Choose at least one row.');
  return updateEach(table, [...new Set(keys)].map((id) => ({ id, values })), actor);
}

async function updateEach(table: EditableTable, edits: RowEdit[], actor: Actor): Promise<ChangeResult> {
  const spec = editable(table);
  const parsed = edits.map((edit) => ({ ...edit, values: parseValues(spec, edit.values, false) }));
  if (parsed.some(({ values }) => Object.keys(values).some((name) => NEVER_IN_BULK.has(name)))) {
    throw new InvalidChangeError(
      spec.table === 'guests' ? "Names can't be changed in bulk. Edit one guest at a time." : "Envelope lines can't be changed in bulk. Edit one household at a time."
    );
  }
  if (parsed.length === 0) throw new InvalidChangeError('Choose at least one row.');
  if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) throw new InvalidChangeError('The same row is listed twice.');
  return change(actor, `${spec.table}.update-many`, async (batch) => {
    const warnings: string[] = [];
    // In order, so two bulk edits can't wait on each other.
    for (const { id: key, values, expectedUpdatedAt } of parsed.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (spec.table === 'site_text') await addText(batch.tx, key);
      const row = await requireVisible(batch.tx, spec.table, key, spec.noun);
      requireFresh(row, expectedUpdatedAt);
      warnings.push(...(await updateRow(batch, spec, row, values)));
    }
    return warnings;
  });
}

async function setRemoved(table: EditableTable, key: string, actor: Actor, removed: boolean): Promise<ChangeResult> {
  const spec = editable(table);
  if (!TABLES[spec.table].removable) throw new InvalidChangeError(`A ${spec.noun} can't be removed.`);
  return change(actor, `${spec.table}.${removed ? 'remove' : 'restore'}`, async (batch) => {
    const { tx } = batch;
    const row = await requireRow(tx, spec.table, key, spec.noun);
    if (Boolean(row.removedAt) === removed) {
      throw new InvalidChangeError(`That ${spec.noun} ${removed ? 'has already been removed' : "isn't removed"}.`);
    }
    const warnings: string[] = [];
    if (removed && spec.table === 'households') {
      const [{ members }] = await tx
        .select({ members: count() })
        .from(guests)
        .where(and(eq(guests.householdId, key), isNull(guests.removedAt)));
      if (members > 0) throw new InvalidChangeError('This household still has people in it. Merge it instead.');
    }
    if (removed && spec.table === 'vendors') {
      for (const [linked, what] of [[expenses, 'expenses'], [payments, 'payments']] as const) {
        const [{ total }] = await tx
          .select({ total: count() })
          .from(linked)
          .where(and(eq(linked.vendorId, key), isNull(linked.removedAt)));
        if (total > 0) warnings.push(`This vendor still has ${total} ${what}.`);
      }
    }
    if (removed && spec.table === 'days') {
      for (const [linked, what] of [[expenses, 'expenses'], [events, 'events']] as const) {
        const [{ total }] = await tx
          .select({ total: count() })
          .from(linked)
          .where(and(eq(linked.dayId, key), isNull(linked.removedAt)));
        if (total > 0) warnings.push(`This day still has ${total} ${what}, which will no longer count its guests.`);
      }
    }
    // Whatever this row belongs to must still be there.
    if (!removed) await checkRow(tx, spec, Object.fromEntries(Object.keys(spec.columns).map((name) => [name, row[name] ?? null])), row);
    await batch.update(spec.table, row, { removedAt: removed ? new Date() : null });
    return warnings;
  });
}

export const recordStore: RecordStore = {
  create,
  update,
  updateMany,
  updateEach,
  remove: (table, key, actor) => setRemoved(table, key, actor, true),
  restore: (table, key, actor) => setRemoved(table, key, actor, false),
};
