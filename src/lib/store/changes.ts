/**
 * Every write goes through a `ChangeBatch`, which writes the row and its audit
 * entry in the same transaction. That is also what makes undo possible.
 *
 * In the audit log, `tableName` is the SQL table name and `before`/`after` use
 * the property names from `src/db/schema.ts` (`firstName`, not `first_name`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { getDb, type Executor, type Tx } from '../../db/client';
import * as schema from '../../db/schema';
import { affectsBudget, budgetProblem, requireOneWedding } from './budget-check';
import { InvalidChangeError } from './errors';
import type { Actor } from './contract';
import type { SavedEntry } from '../../content/site-text';
import { changesEmails, refuseNewAddress } from './outside-links';
import { clearSnapshot } from './snapshot-cache';

export type Row = Record<string, unknown>;

interface TableInfo {
  table: PgTable;
  /** Property names of the primary key. */
  keys: string[];
  /** Has `removedAt`. */
  removable: boolean;
}

const info = (table: PgTable, keys = ['id'], removable = true): TableInfo => ({ table, keys, removable });

/** Every table an audited change may touch. A name from anywhere else is refused. */
export const TABLES = {
  households: info(schema.households),
  guests: info(schema.guests),
  days: info(schema.days),
  events: info(schema.events),
  rsvp_answers: info(schema.rsvpAnswers, ['guestId', 'wedding'], false),
  rsvp_event_choices: info(schema.rsvpEventChoices, ['guestId', 'eventId'], false),
  budget_categories: info(schema.budgetCategories),
  vendors: info(schema.vendors),
  expenses: info(schema.expenses),
  payments: info(schema.payments),
  price_tiers: info(schema.priceTiers),
  budget_assumptions: info(schema.budgetAssumptions, ['key'], false),
  site_text: info(schema.siteText, ['key'], false),
  planning_pages: info(schema.planningPages),
  file_links: info(schema.fileLinks),
  gifts: info(schema.gifts),
  gift_guests: info(schema.giftGuests, ['giftId', 'guestId']),
  seating_tables: info(schema.seatingTables),
  seats: info(schema.seats),
} satisfies Record<string, TableInfo>;

/** Belonged to each guest until 3.3.3, and to the household since. Older history still has them on guests. */
export const MOVED_COLUMNS = ['mailingAddress', 'mailingPlace', 'apartment', 'envelopeNames'];
export const isOldAddressEdit = (entry: { tableName: string; before: Row | null }): boolean =>
  entry.tableName === 'guests' && Object.keys(entry.before ?? {}).some((column) => MOVED_COLUMNS.includes(column));

export type TableName = keyof typeof TABLES;

export function isTableName(name: string): name is TableName {
  return Object.hasOwn(TABLES, name);
}

// Drizzle can't type a table chosen at run time. Names only ever come from TABLES.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dynamic = (name: TableName): any => TABLES[name].table;

export const rowKey = (name: TableName, row: Row): string =>
  TABLES[name].keys.map((key) => String(row[key])).join(':');

function keyFilter(name: TableName, key: string): SQL {
  const { keys } = TABLES[name];
  const parts = key.split(':');
  if (parts.length !== keys.length) throw new Error(`Bad key for ${name}`);
  return and(...keys.map((column, i) => eq(dynamic(name)[column], parts[i])))!;
}

/** Reads one row and holds it until the transaction ends. */
export async function lockRow(tx: Tx, name: TableName, key: string): Promise<Row | null> {
  const [row] = await tx.select().from(dynamic(name)).where(keyFilter(name, key)).for('update');
  return (row as Row | undefined) ?? null;
}

/** Plain JSON, so a database row and an audit entry can be compared. */
export const toJson = (value: unknown): unknown =>
  value === undefined ? null : JSON.parse(JSON.stringify(value));

/** JSON with sorted keys: Postgres reorders the keys of `jsonb` values. */
export function stableJson(value: unknown): string {
  return JSON.stringify(toJson(value), (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item
  );
}

export const sameValue = (a: unknown, b: unknown): boolean => stableJson(a) === stableJson(b);

export const hash = (value: unknown): string => createHash('sha256').update(stableJson(value)).digest('hex');

/** Turns audit JSON back into column values: only timestamps differ. */
export function fromJson(name: TableName, values: Row): Row {
  const table = dynamic(name);
  return Object.fromEntries(
    Object.entries(values).map(([column, value]) => {
      if (!table[column]) throw new Error(`Unknown column ${name}.${column}`);
      const isDate = table[column].dataType === 'date' && typeof value === 'string';
      return [column, isDate ? new Date(value) : value];
    })
  );
}

interface Entry {
  tableName: string;
  rowKey: string;
  before: Row | null;
  after: Row | null;
}

/** Changing any of these can change what the guest site shows. */
const SNAPSHOT_TABLES = new Set(['guests', 'households', 'events', 'rsvp_answers', 'rsvp_event_choices', 'budget_assumptions', 'site_text']);
const CALENDAR_GUEST_COLUMNS = ['country', 'invitedNyc', 'invitedFrance', 'disabledNycAt', 'disabledFranceAt', 'removedAt'];
const CALENDAR_EVENT_COLUMNS = [
  'wedding', 'name', 'nameFr', 'date', 'startTime', 'duration', 'location', 'locationFr',
  'description', 'descriptionFr', 'showOnWebsite', 'removedAt',
];

export class ChangeBatch {
  readonly batchId = randomUUID();
  private readonly entries = new Map<string, Entry>();
  /** Set once a change could affect the budget: what was already wrong with it before. */
  private budgetBefore?: { problem: string | null };

  constructor(
    readonly tx: Tx,
    readonly actor: Actor,
    readonly action: string,
    private readonly undoesBatchId?: string
  ) {}

  /**
   * Writes only the columns that differ from `current`, which must have been
   * read under a lock in this transaction. Returns the row as it now is.
   */
  async update(name: TableName, current: Row, patch: Row): Promise<Row> {
    const changed = Object.fromEntries(
      Object.entries(name === 'households' ? this.withAddressCheck(current, patch) : patch).filter(([column, value]) => !sameValue(current[column], value))
    );
    if (Object.keys(changed).length === 0) return current;
    if (name === 'guests' && 'email' in changed) await this.requireOpenEmail(String(current.id));
    if (name === 'events') this.requireHiddenEvent(current, Object.keys(changed));
    if (current.key === 'nightlyRepayment' && 'value' in changed) this.requireOwnRoomPrice();
    if (name === 'site_text' && ['claude', 'chatgpt'].includes(this.actor.channel)) {
      const { en, fr, frenchStatus } = { ...current, ...changed } as unknown as SavedEntry;
      await refuseNewAddress(this.tx, String(current.key), { en, fr, frenchStatus });
      if (await changesEmails(this.tx, String(current.key), { en, fr, frenchStatus })) {
        throw new InvalidChangeError('This changes the emails guests get, so it needs Sam or Margaux’s passkey, under Email in /admin.');
      }
    }
    await this.noteBudget(name, Object.keys(changed));
    // The triggers from migration 0012 leave the addresses to us. Goes with them.
    if (name === 'guests' && 'householdId' in changed) await this.tx.execute(sql`select set_config('sargaux.moves_addresses', 'on', true)`);

    // Always later than the last edit, even within one millisecond, because
    // `expectedUpdatedAt` compares it.
    const previous = current.updatedAt instanceof Date ? current.updatedAt.getTime() : 0;
    const updatedAt = new Date(Math.max(Date.now(), previous + 1));
    const key = rowKey(name, current);
    const [after] = await this.tx
      .update(dynamic(name))
      .set({ ...changed, updatedAt })
      .where(keyFilter(name, key))
      .returning();
    const columns = Object.keys(changed);
    const pick = (row: Row) => Object.fromEntries(columns.map((column) => [column, row[column]]));
    this.record(name, key, pick(current), pick(after as Row));
    return after as Row;
  }

  /** A check says something about one exact address, so changing that forgets it. Only a person can say an address is right. */
  private withAddressCheck(current: Row, patch: Row): Row {
    const moved = ['mailingAddress', 'apartment'].some((column) => column in patch && !sameValue(current[column], patch[column]));
    // The same mark on a new address is a new claim.
    const claims = Boolean(patch.addressChecked) && (moved || !sameValue(current.addressChecked, patch.addressChecked));
    // Undo only brings back what a person said before.
    if (claims && this.action !== 'household.merge' && !this.undoesBatchId && ['claude', 'chatgpt'].includes(this.actor.channel)) {
      throw new InvalidChangeError('Only Sam or Margaux can mark an address as checked.');
    }
    return moved ? { addressChecked: null, ...patch } : patch;
  }

  /**
   * Our own addresses change only in `/admin`, by any route, undo included. Tests of
   * guest emails go there, an AI may be following a guest's instructions, and anyone
   * can log in to the guest site by typing our names.
   */
  private async requireOpenEmail(guestId: string): Promise<void> {
    if (['admin', 'script'].includes(this.actor.channel)) return;
    const { admins } = schema;
    const [admin] = await this.tx.select({ id: admins.id }).from(admins).where(and(eq(admins.guestId, guestId), eq(admins.role, 'owner')));
    if (admin) throw new InvalidChangeError('This email address can only be changed by Sam or Margaux.');
  }

  /**
   * An AI never decides what guests read. An event's words reach RSVP pages, calendars
   * and automatic emails, so over MCP one that guests can see changes only in its notes,
   * and none can be shown or cancelled. By any route: one row, many, or undo.
   */
  private requireHiddenEvent(event: Row, columns: string[]): void {
    if (!['claude', 'chatgpt'].includes(this.actor.channel)) return;
    const shown = event.showOnWebsite === true;
    const seen = shown && (!event.removedAt || columns.includes('removedAt'));
    if (!columns.includes('showOnWebsite') && !(seen && columns.some((column) => column !== 'notes'))) return;
    throw new InvalidChangeError(
      `Guests can see this event, or would, so only Sam or Margaux can do that: /admin/events${event.id ? `/${String(event.id)}` : ''}`
    );
  }

  /** The same rule for the nightly room price, which the website shows. */
  private requireOwnRoomPrice(): void {
    if (!['claude', 'chatgpt'].includes(this.actor.channel)) return;
    throw new InvalidChangeError('Guests can see the room price, so only Sam or Margaux can change it: /admin/housing');
  }

  private async noteBudget(name: TableName, columns: string[]): Promise<void> {
    if (!this.budgetBefore && affectsBudget(name, columns)) this.budgetBefore = { problem: await budgetProblem(this.tx) };
  }

  /** Refuses a change that breaks the budget. One that was already broken may be fixed a step at a time. */
  private async requireBudget(): Promise<void> {
    if (!this.budgetBefore) return;
    await requireOneWedding(this.tx, [...this.entries.values()]);
    if (this.budgetBefore.problem !== null) return;
    const problem = await budgetProblem(this.tx);
    if (problem) throw new InvalidChangeError(problem);
  }

  async insert(name: TableName, values: Row): Promise<Row> {
    if (name === 'events' && values.showOnWebsite === true) this.requireHiddenEvent(values, ['showOnWebsite']);
    await this.noteBudget(name, Object.keys(values));
    const [row] = (await this.tx.insert(dynamic(name)).values(values).returning()) as Row[];
    const { createdAt: _created, updatedAt: _updated, ...after } = row;
    this.record(name, rowKey(name, row), null, after);
    return row;
  }

  /** For rows written another way, such as submissions. */
  record(tableName: string, key: string, before: Row | null, after: Row | null): void {
    const id = `${tableName}|${key}`;
    const earlier = this.entries.get(id);
    this.entries.set(id, {
      tableName,
      rowKey: key,
      // One entry per row and batch, so undo has a single before and after.
      before: earlier
        ? earlier.before && { ...(toJson(before) as Row | null), ...earlier.before }
        : (toJson(before) as Row | null),
      after: { ...earlier?.after, ...(toJson(after) as Row) },
    });
  }

  async flush(): Promise<void> {
    if (this.entries.size === 0) return;
    await this.requireBudget();
    await this.tx.insert(schema.auditLog).values(
      [...this.entries.values()].map((entry) => ({
        ...entry,
        channel: this.actor.channel,
        adminId: this.actor.adminId ?? null,
        guestId: this.actor.guestId ?? null,
        action: this.action,
        batchId: this.batchId,
        undoesBatchId: this.undoesBatchId ?? null,
      }))
    );
  }

  get affectsSite(): boolean {
    return [...this.entries.values()].some((entry) => SNAPSHOT_TABLES.has(entry.tableName));
  }

  /** Changed something the cached pages show. The RSVP pages, never cached, are the only others with event details. */
  get pagesStale(): boolean {
    return [...this.entries.values()].some(
      ({ tableName, rowKey: key }) => tableName === 'site_text' || (tableName === 'budget_assumptions' && key === 'nightlyRepayment')
    );
  }

  /** Guests whose calendar file no longer matches the data. */
  async calendarGuestIds(): Promise<string[]> {
    const ids = new Set<string>();
    const eventIds: string[] = [];
    for (const { tableName, rowKey: key, after } of this.entries.values()) {
      const columns = Object.keys(after ?? {});
      if (tableName === 'guests' && columns.some((column) => CALENDAR_GUEST_COLUMNS.includes(column))) ids.add(key);
      if (tableName === 'rsvp_answers' || tableName === 'rsvp_event_choices') ids.add(key.split(':')[0]);
      if (tableName === 'events' && columns.some((column) => CALENDAR_EVENT_COLUMNS.includes(column))) eventIds.push(key);
    }
    if (eventIds.length > 0) {
      const { rsvpEventChoices } = schema;
      const rows = await this.tx
        .select({ guestId: rsvpEventChoices.guestId })
        .from(rsvpEventChoices)
        .where(and(inArray(rsvpEventChoices.eventId, eventIds), eq(rsvpEventChoices.attending, true)));
      for (const row of rows) ids.add(row.guestId);
    }
    return [...ids].sort();
  }
}

/** One transaction, its audit entries, and the cache clear that must follow the commit. */
export async function runBatch<T>(
  actor: Actor,
  action: string,
  work: (batch: ChangeBatch) => Promise<T>,
  undoesBatchId?: string
): Promise<{ value: T; batchId: string; calendarGuestIds: string[]; pagesStale: boolean }> {
  const { affectsSite, ...result } = await getDb().transaction(async (tx) => {
    const batch = new ChangeBatch(tx, actor, action, undoesBatchId);
    const value = await work(batch);
    await batch.flush();
    return {
      value,
      batchId: batch.batchId,
      calendarGuestIds: await batch.calendarGuestIds(),
      pagesStale: batch.pagesStale,
      affectsSite: batch.affectsSite,
    };
  });
  if (affectsSite) await clearSnapshot();
  return result;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export type GuestRow = typeof schema.guests.$inferSelect;
export type HouseholdRow = typeof schema.households.$inferSelect;

/**
 * Lock order, everywhere: households by ID, then guests by ID, then the rest.
 * An RSVP and a household change both take the household first, so one waits for
 * the other instead of mixing with it.
 */
export async function readHouseholds(db: Executor, ids: string[], lock: boolean): Promise<HouseholdRow[]> {
  const { households } = schema;
  if (ids.length === 0) return [];
  const query = db.select().from(households).where(inArray(households.id, ids)).orderBy(asc(households.id));
  return lock ? query.for('update') : query;
}

export async function readGuests(db: Executor, where: SQL, lock: boolean): Promise<GuestRow[]> {
  const { guests } = schema;
  const query = db.select().from(guests).where(where).orderBy(asc(guests.id));
  return lock ? query.for('update') : query;
}

export const notRemoved = isNull(schema.guests.removedAt);
