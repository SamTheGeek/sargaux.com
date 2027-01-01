/**
 * Writes a mapped export into Postgres, in one transaction.
 *
 * Safe to repeat. Rows are matched by ID, unchanged rows are left alone, and
 * anything changed since by a person or the new site is never overwritten:
 *
 * - A row whose audit log has an entry from anyone but the importer is kept.
 * - An RSVP answer is kept when the new site's reply, reset or edit is newer
 *   than the Notion reply. An older one gives way to the newer Notion reply.
 *
 * Decisions in the corrections file are part of the mapped rows already, so they
 * go in with everything else and repeating the import doesn't undo them.
 *
 * After a rollback, Notion also holds copies of what was made on the new site.
 * With the ID map those are recognised and not added again; see `id-map.ts`.
 *
 * The result is checked against the export before the commit. Any mismatch, or
 * `write: false`, rolls everything back.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, getTableColumns, getTableName, ne, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { Database, Tx } from '../../db/client';
import * as schema from '../../db/schema';
import { canonical, same, stableId } from './ids';
import type { IdMap } from './id-map';
import type { Mapped, MapResult, MappedSubmission } from './map';
import type { NotionExport } from './notion';
import { payloadKey } from './rsvps';
import { verifyImport, type Check } from './verify';

type Row = Record<string, unknown>;

/** In the order foreign keys need. RSVPs go in between; see `importInto`. */
const TABLES = [
  ['households', schema.households, ['id']],
  ['guests', schema.guests, ['id']],
  ['days', schema.days, ['id']],
  ['events', schema.events, ['id']],
  ['budgetCategories', schema.budgetCategories, ['id']],
  ['vendors', schema.vendors, ['id']],
  ['expenses', schema.expenses, ['id']],
  ['payments', schema.payments, ['id']],
  ['priceTiers', schema.priceTiers, ['id']],
  ['budgetAssumptions', schema.budgetAssumptions, ['key']],
  ['gifts', schema.gifts, ['id']],
  ['giftGuests', schema.giftGuests, ['giftId', 'guestId']],
  ['fileLinks', schema.fileLinks, ['id']],
] as const satisfies readonly (readonly [keyof Mapped, PgTable, readonly string[]])[];

export interface TableChanges {
  inserted: number;
  updated: number;
  hidden: number;
  unchanged: number;
  /** Changed on the new site since the import, so left alone. */
  kept: number;
}
export interface ImportResult {
  committed: boolean;
  changes: Record<string, TableChanges>;
  /** Kept rows where Notion has also changed. Someone has to choose. */
  conflicts: string[];
  /** Rows that were imported before and have since gone from Notion. */
  hidden: string[];
  notes: string[];
  checks: Check[];
}

interface HumanEdit {
  latest: Date;
  /** Column values just before the first edit: what Notion held at import. */
  original: Map<string, unknown>;
  /** Made on the new site, so Notion can only have a copy. */
  created: boolean;
}

/** What a copy in Notion can't hold, or holds differently, so it is no sign of a change there. */
const NOT_COPIED = ['createdAt', 'notionRsvpStatus', 'sortOrder', 'bedCap', 'isTest', 'label', 'mailingPlace'];
/** What the copy script fills in when it is empty here. */
const FILLED_IN = ['invitationTitle', 'status'];
/** Notion may round a time to the minute. */
const MINUTE = 60_000;

const keyFrom = (primaryKey: readonly string[]) => (row: Row) => primaryKey.map((column) => String(row[column])).join(':');
const plain = (name: string) => name.replaceAll('_', '').toLowerCase();
const show = (value: unknown) => {
  const out = canonical(value);
  return out.length > 80 ? `${out.slice(0, 80)}…` : out;
};

class Importer {
  readonly changes: Record<string, TableChanges> = {};
  readonly conflicts: string[] = [];
  readonly hidden: string[] = [];
  readonly notes: string[] = [];
  /** `table:key` of every row the checks must not compare with Notion. */
  readonly kept = new Set<string>();
  readonly batchId = randomUUID();
  /** Response pages that only repeat a submission already here: page → submission. */
  readonly echoes = new Map<string, string>();
  private edits = new Map<string, HumanEdit>();

  constructor(private tx: Tx, private idMap: IdMap | undefined) {}

  /** Refuses a map that doesn't fit this database, and an import that would add copies as new rows. */
  async checkIdMap(notInNotion: boolean) {
    const rows = { days: schema.days, events: schema.events, guests: schema.guests };
    const mapped = new Set<string>();
    for (const [table, source] of Object.entries(rows)) {
      const stored = new Map((await this.tx.select({ id: source.id, removedAt: source.removedAt }).from(source)).map((row) => [row.id, row]));
      for (const { table: where, id } of this.idMap?.rows.values() ?? []) {
        if (where !== table) continue;
        if (!stored.has(id)) throw new Error(`ID map: ${table} has no row ${id} in this database. Is this the right map, and the right --to?`);
        mapped.add(id);
        const key = `${table}:${id}`;
        const edit = this.edits.get(key);
        this.edits.set(key, { latest: edit?.latest ?? new Date(0), original: edit?.original ?? new Map(), created: true });
      }
      const loose = [...this.edits].flatMap(([key, edit]) => {
        const [where, id] = key.split(':');
        return where === table && edit.created && !mapped.has(id) && stored.get(id)?.removedAt === null ? [id] : [];
      });
      if (loose.length && !notInNotion) {
        throw new Error(
          `${loose.length} ${table} made on the new site ${this.idMap ? 'are missing from the ID map' : 'are here, and no ID map was given'}: ${loose.join(', ')}.\n` +
            'If the site ever went back to Notion, pass the latest notion-id-map.json with --id-map, or they will be added twice.\n' +
            'If these were never copied to Notion, as on cutover day, add --not-in-notion.'
        );
      }
    }
    const known = new Set((await this.tx.select({ id: schema.rsvpSubmissions.id }).from(schema.rsvpSubmissions)).map((row) => row.id));
    for (const id of this.idMap?.submissions.values() ?? []) {
      if (!known.has(id)) throw new Error(`ID map: there is no submission ${id} in this database. Is this the right map, and the right --to?`);
    }
  }

  /** Keeps a household's own ID when Notion groups the same people together. The new site makes IDs the importer can't work out. */
  async keepHouseholds(rows: Mapped, moved: (guestId: string) => boolean): Promise<Mapped> {
    const homes = new Map((await this.tx.select().from(schema.households)).map((row) => [row.id, row]));
    const homeOf = new Map((await this.tx.select().from(schema.guests)).map((row) => [row.id, row.householdId]));
    const members = Map.groupBy(rows.guests.filter((guest) => !moved(guest.id!)), (guest) => guest.householdId);
    const wanted = new Set(rows.households.map((row) => row.id));
    const rename = new Map<string, string>();
    for (const [id, guests] of members) {
      const current = new Set(guests.flatMap((guest) => homeOf.get(guest.id!) ?? []));
      const [home] = current;
      if (current.size === 1 && !wanted.has(home) && ![...rename.values()].includes(home)) rename.set(id, home);
    }
    return {
      ...rows,
      households: rows.households.map((row) => {
        const home = homes.get(rename.get(row.id!) ?? '');
        return home ? { ...row, id: home.id, label: home.label, createdAt: home.createdAt } : row;
      }),
      guests: rows.guests.map((guest) => ({ ...guest, householdId: rename.get(guest.householdId) ?? guest.householdId })),
      submissions: rows.submissions.map((row) => (row.sentFrom ? { ...row, sentFrom: rename.get(row.sentFrom) ?? row.sentFrom } : row)),
    };
  }

  async readEdits() {
    const rows = await this.tx
      .select()
      .from(schema.auditLog)
      .where(ne(schema.auditLog.channel, 'import'))
      .orderBy(schema.auditLog.id);
    for (const row of rows) {
      const key = `${plain(row.tableName)}:${row.rowKey}`;
      const edit: HumanEdit = this.edits.get(key) ?? { latest: row.at, original: new Map(), created: false };
      if (row.before === null) edit.created = true;
      edit.latest = row.at;
      for (const [column, value] of Object.entries(row.before ?? {})) {
        if (!edit.original.has(plain(column))) edit.original.set(plain(column), value);
      }
      this.edits.set(key, edit);
    }
  }
  editOf(table: PgTable, key: string) {
    return this.edits.get(`${plain(getTableName(table))}:${key}`);
  }
  tally(table: PgTable): TableChanges {
    return (this.changes[getTableName(table)] ??= { inserted: 0, updated: 0, hidden: 0, unchanged: 0, kept: 0 });
  }
  keep(table: PgTable, key: string) {
    this.tally(table).kept++;
    this.kept.add(`${getTableName(table)}:${key}`);
  }

  async insert(table: PgTable, rows: Row[]) {
    for (let start = 0; start < rows.length; start += 500) {
      await this.tx.insert(table).values(rows.slice(start, start + 500));
    }
    this.tally(table).inserted += rows.length;
  }

  /** Updates only the columns that differ, and records what they were. */
  async update(table: PgTable, primaryKey: readonly string[], current: Row, changed: Row, action = 'import.update') {
    const columns = getTableColumns(table) as Record<string, PgColumn>;
    const match: SQL[] = primaryKey.map((name) => eq(columns[name], current[name]));
    await this.tx.update(table).set(changed).where(and(...match));
    await this.tx.insert(schema.auditLog).values({
      channel: 'import',
      action,
      tableName: getTableName(table),
      rowKey: primaryKey.map((name) => String(current[name])).join(':'),
      before: Object.fromEntries(Object.keys(changed).map((name) => [name, current[name] ?? null])),
      after: changed,
      batchId: this.batchId,
    });
  }

  async sync(table: PgTable, primaryKey: readonly string[], wanted: Row[]) {
    const name = getTableName(table);
    const tally = this.tally(table);
    const keyOf = keyFrom(primaryKey);
    const removable = 'removedAt' in getTableColumns(table);
    const existing = new Map(((await this.tx.select().from(table)) as Row[]).map((row) => [keyOf(row), row]));
    const wantedKeys = new Set(wanted.map(keyOf));
    if (wantedKeys.size !== wanted.length) throw new Error(`The export gives ${name} the same row twice.`);

    const fresh: Row[] = [];
    for (const row of wanted) {
      const key = keyOf(row);
      const current = existing.get(key);
      if (!current) {
        fresh.push(row);
        continue;
      }
      const changed = Object.fromEntries(
        Object.entries(removable ? { removedAt: null, ...row } : row).filter(
          ([column, value]) => value !== undefined && !same(value, current[column])
        )
      );
      const edit = this.editOf(table, key);
      if (edit) {
        this.keep(table, key);
        const alsoInNotion = Object.entries(changed).filter(
          ([column, value]) =>
            !(edit.created && (NOT_COPIED.includes(column) || (column === 'notes' && !value) || (FILLED_IN.includes(column) && !current[column]))) &&
            (!edit.original.has(plain(column)) || !same(edit.original.get(plain(column)), value))
        );
        for (const [column, value] of alsoInNotion) {
          this.conflicts.push(`${name} ${key}, ${column}: Notion has ${show(value)}, the new site has ${show(current[column])}. Kept the new site's.`);
        }
      } else if (Object.keys(changed).length) {
        await this.update(table, primaryKey, current, changed);
        tally.updated++;
      } else {
        tally.unchanged++;
      }
    }
    await this.insert(table, fresh);
  }

  /** Hides rows from an earlier import that Notion no longer has. Rows made on the new site always have an edit logged. */
  async hideGone(table: PgTable, primaryKey: readonly string[], wanted: Row[], stillUsed?: (row: Row) => boolean) {
    if (!('removedAt' in getTableColumns(table))) return;
    const keyOf = keyFrom(primaryKey);
    const wantedKeys = new Set(wanted.map(keyOf));
    for (const row of (await this.tx.select().from(table)) as Row[]) {
      const key = keyOf(row);
      if (wantedKeys.has(key) || row.removedAt || this.editOf(table, key) || stillUsed?.(row)) continue;
      await this.update(table, primaryKey, row, { removedAt: new Date() }, 'import.hide');
      this.tally(table).hidden++;
      this.hidden.push(`${getTableName(table)} ${key}`);
    }
  }

  /** Adds replies not seen before. Returns the submission that now stands for each reply. */
  async submissions(wanted: MappedSubmission[], answers: Mapped['answers']): Promise<Map<string, { id: string; submittedAt: Date }>> {
    const table = schema.rsvpSubmissions;
    const homes = new Map(
      (await this.tx.select({ id: schema.guests.id, home: schema.guests.householdId }).from(schema.guests)).map(
        (row) => [row.id, row.home]
      )
    );
    const known = new Map<string, typeof table.$inferSelect>();
    const all = await this.tx.select().from(table).orderBy(table.submittedAt);
    const byId = new Map(all.map((row) => [row.id, row]));
    const stored = new Map((await this.tx.select().from(schema.rsvpAnswers)).map((row) => [`${row.guestId}:${row.wedding}`, row]));
    const chosen = Map.groupBy((await this.tx.select().from(schema.rsvpEventChoices)).filter((row) => row.attending), (row) => row.guestId);
    const weddingOf = new Map((await this.tx.select().from(schema.events)).map((row) => [row.id, row.wedding]));
    const answersFrom = Map.groupBy(answers, (answer) => answer.replyKey);

    /** Everything the page says is what is stored already. */
    const agrees = (row: Pick<MappedSubmission, 'replyKey' | 'dietary' | 'message'>, from: typeof table.$inferSelect) =>
      (row.dietary ?? '') === (from.dietary ?? '') && (row.message ?? '') === (from.message ?? '') &&
      (answersFrom.get(row.replyKey) ?? []).every((answer) => {
        const now = stored.get(`${answer.guestId}:${answer.wedding}`);
        const events = (chosen.get(answer.guestId) ?? []).map((choice) => choice.eventId).filter((id) => weddingOf.get(id) === answer.wedding);
        return now && same(
          [answer.attending, answer.stayingFriday, answer.stayingSaturday, [...new Set(answer.eventIds)].sort()],
          [now.attending, now.stayingFriday, now.stayingSaturday, events.sort()]
        );
      });
    /** The submission a response page was copied from, unless someone has replied or edited it since. */
    const copiedFrom = (row: MappedSubmission) => {
      if (!row.notionPageId) return undefined;
      const sentAt = row.submittedAt!.getTime();
      const near = (from: { submittedAt: Date }) => Math.abs(sentAt - from.submittedAt.getTime()) < MINUTE;
      const recorded = byId.get(this.idMap?.submissions.get(row.notionPageId) ?? '');
      if (recorded && near(recorded) && (recorded.channel !== 'import' || agrees(row, recorded))) return recorded;
      // The copy script reuses a household's page for its newer reply, which the map doesn't mention.
      for (const answer of answersFrom.get(row.replyKey) ?? []) {
        const from = byId.get(stored.get(`${answer.guestId}:${answer.wedding}`)?.submissionId ?? '');
        if (from && from.channel !== 'import' && near(from)) return from;
      }
      // Or it rewrote the page the answer came from, after a household changed.
      const own = known.get(row.replyKey);
      return this.idMap && own && near(own) && agrees(row, own) ? own : undefined;
    };
    for (const row of all) {
      const key = row.notionPageId ?? (row.payload as { key?: string } | null)?.key;
      if (row.kind === 'import' && key) known.set(key, row);
    }
    const current = new Map<string, { id: string; submittedAt: Date }>();
    const fresh: (typeof table.$inferInsert)[] = [];
    for (const item of wanted) {
      const { replyKey, submitterId, sentFrom, lastEdited, ...row } = item;
      const previous = known.get(replyKey);
      const householdId = sentFrom ?? homes.get(submitterId);
      if (!householdId) throw new Error(`Response ${replyKey} belongs to a guest who was not imported.`);
      if (previous && payloadKey(previous.payload) === payloadKey(row.payload)) {
        current.set(replyKey, previous);
        this.tally(table).unchanged++;
        continue;
      }
      const source = copiedFrom(item);
      if (source) {
        current.set(replyKey, source);
        this.echoes.set(replyKey, source.id);
        this.tally(table).unchanged++;
        continue;
      }
      let submittedAt = row.submittedAt!;
      if (previous && submittedAt <= previous.submittedAt) {
        // Edited by hand in Notion, which leaves "Submitted At" alone.
        submittedAt = new Date(Math.max(lastEdited.getTime(), previous.submittedAt.getTime() + 1000));
        this.notes.push(
          row.notionPageId
            ? `Response ${replyKey} was edited in Notion without a new reply. Added as a second version.`
            : `The answer imported for ${submitterId} without a Notion response has changed. Added as a second version.`
        );
      }
      const id = previous ? stableId('submission', replyKey, submittedAt.toISOString()) : replyKey;
      fresh.push({ ...row, id, householdId, submittedAt });
      current.set(replyKey, { id, submittedAt });
    }
    await this.insert(table, fresh);
    return current;
  }

  async answers(wanted: Mapped['answers'], submissionFor: Map<string, { id: string; submittedAt: Date }>, exportedAt: Date) {
    const { rsvpAnswers, rsvpEventChoices, rsvpSubmissions, events } = schema;
    const submissions = new Map(
      (await this.tx
        .select({ id: rsvpSubmissions.id, channel: rsvpSubmissions.channel, submittedAt: rsvpSubmissions.submittedAt, householdId: rsvpSubmissions.householdId })
        .from(rsvpSubmissions)).map((row) => [row.id, row])
    );
    const weddingOf = new Map((await this.tx.select().from(events)).map((row) => [row.id, row.wedding]));
    const existing = new Map((await this.tx.select().from(rsvpAnswers)).map((row) => [`${row.guestId}:${row.wedding}`, row]));
    const choices = new Map<string, (typeof rsvpEventChoices.$inferSelect)[]>();
    for (const row of await this.tx.select().from(rsvpEventChoices)) {
      const key = `${row.guestId}:${weddingOf.get(row.eventId)}`;
      choices.set(key, [...(choices.get(key) ?? []), row]);
    }
    /** When the new site last had a say in this answer. */
    const siteChange = (key: string): Date | null => {
      const row = existing.get(key);
      const from = row && submissions.get(row.submissionId);
      const times = [
        this.editOf(rsvpAnswers, key)?.latest,
        ...(choices.get(key) ?? []).map((choice) => this.editOf(rsvpEventChoices, `${choice.guestId}:${choice.eventId}`)?.latest),
        ...(from && from.channel !== 'import' ? [from.submittedAt, row.answeredAt] : []),
      ].filter((time) => time !== undefined);
      return times.length ? new Date(Math.max(...times.map(Number))) : null;
    };

    const freshAnswers: Row[] = [];
    const freshChoices: Row[] = [];
    const put = async (table: PgTable, key: readonly string[], current: Row | undefined, row: Row, fresh: Row[]) => {
      if (!current) return void fresh.push(row);
      const changed = Object.fromEntries(Object.entries(row).filter(([column, value]) => !same(value, current[column])));
      if (!Object.keys(changed).length) return void this.tally(table).unchanged++;
      await this.update(table, key, current, changed);
      this.tally(table).updated++;
    };

    for (const { replyKey, linksOnly, corrected, eventIds, ...answer } of wanted) {
      const { id: submissionId, submittedAt } = submissionFor.get(replyKey)!;
      if (linksOnly || corrected) answer.answeredAt = submittedAt;
      const key = `${answer.guestId}:${answer.wedding}`;
      const before = existing.get(key);
      // Notion's copy of the time may be rounded.
      if (this.echoes.has(replyKey)) answer.answeredAt = before?.answeredAt ?? submittedAt;
      const mine = choices.get(key) ?? [];
      // A copied page speaks for the whole household. Someone whose answer came from an earlier reply keeps it.
      if (this.echoes.has(replyKey) && before && before.submissionId !== submissionId && before.attending === answer.attending) {
        this.keep(rsvpAnswers, key);
        mine.forEach((choice) => this.keep(rsvpEventChoices, `${choice.guestId}:${choice.eventId}`));
        continue;
      }
      const changedOnSite = siteChange(key);
      if (before && changedOnSite && (linksOnly || changedOnSite >= answer.answeredAt)) {
        this.keep(rsvpAnswers, key);
        mine.forEach((choice) => this.keep(rsvpEventChoices, `${choice.guestId}:${choice.eventId}`));
        if (before.attending !== answer.attending) {
          this.notes.push(`Answer ${key}: kept the new site's (${changedOnSite.toISOString()}), which is newer than Notion's (${answer.answeredAt.toISOString()}).`);
        }
        continue;
      }
      if (before && changedOnSite) this.notes.push(`Answer ${key}: a newer reply from ${corrected ? 'the corrections file' : 'Notion'} (${answer.answeredAt.toISOString()}) replaced the new site's.`);
      await put(rsvpAnswers, ['guestId', 'wedding'], before, { ...answer, submissionId }, freshAnswers);
      const events = new Set([...eventIds, ...mine.map((choice) => choice.eventId)]);
      for (const eventId of events) {
        const current = mine.find((choice) => choice.eventId === eventId);
        const row = { guestId: answer.guestId, eventId, attending: eventIds.includes(eventId), submissionId };
        await put(rsvpEventChoices, ['guestId', 'eventId'], current, row, freshChoices);
      }
    }
    await this.insert(rsvpAnswers, freshAnswers);
    await this.insert(rsvpEventChoices, freshChoices);

    // A response deleted in Notion since the last import becomes a reset, so the old answer stays in history.
    const stillAnswered = new Set(wanted.map((answer) => `${answer.guestId}:${answer.wedding}`));
    for (const [key, row] of existing) {
      if (stillAnswered.has(key)) continue;
      if (row.attending === null && !siteChange(key)) {
        // Reset by an earlier import. Nothing in Notion to compare it with.
        this.kept.add(`rsvp_answers:${key}`);
        this.tally(rsvpAnswers).unchanged++;
        for (const choice of choices.get(key) ?? []) {
          this.kept.add(`rsvp_event_choices:${choice.guestId}:${choice.eventId}`);
          this.tally(rsvpEventChoices).unchanged++;
        }
        continue;
      }
      if (siteChange(key)) {
        this.keep(rsvpAnswers, key);
        (choices.get(key) ?? []).forEach((choice) => this.keep(rsvpEventChoices, `${choice.guestId}:${choice.eventId}`));
        continue;
      }
      const id = stableId('reset', key, exportedAt.toISOString());
      await this.insert(rsvpSubmissions, [{
        id, wedding: row.wedding, householdId: submissions.get(row.submissionId)!.householdId, kind: 'reset', channel: 'import',
        submittedAt: exportedAt, payload: { reason: 'This guest has no response in the newer Notion export.', guestId: row.guestId, replaces: row.submissionId },
      }]);
      await this.update(rsvpAnswers, ['guestId', 'wedding'], row, {
        attending: null, stayingFriday: false, stayingSaturday: false, submissionId: id, answeredAt: exportedAt,
      });
      this.tally(rsvpAnswers).updated++;
      this.kept.add(`rsvp_answers:${key}`);
      for (const choice of choices.get(key) ?? []) {
        await this.update(rsvpEventChoices, ['guestId', 'eventId'], choice, { attending: false, submissionId: id });
        this.tally(rsvpEventChoices).updated++;
        this.kept.add(`rsvp_event_choices:${choice.guestId}:${choice.eventId}`);
      }
      this.notes.push(`Answer ${key} is no longer in Notion. Now counts as not replied.`);
    }
  }

  /** Moves what only the new site put on a merged day. The rest already arrived with the right day. */
  async leaveDay(from: string, to: string) {
    for (const table of [schema.events, schema.expenses]) {
      for (const row of await this.tx.select().from(table).where(eq(table.dayId, from))) {
        await this.update(table, ['id'], row, { dayId: to });
        this.tally(table).updated++;
      }
    }
  }

  changedAnything() {
    return Object.values(this.changes).some((tally) => tally.inserted || tally.updated || tally.hidden);
  }
}

class Rollback extends Error {}

export async function importInto(
  db: Database,
  data: NotionExport,
  { rows: mappedRows, disagreements, corrections, corrected }: MapResult,
  options: {
    write: boolean;
    exportName: string;
    /** Needed after a rollback. `data` and the mapped rows must already use it. */
    idMap?: IdMap;
    /** Someone has confirmed that rows made on the new site were never copied to Notion. */
    notInNotion?: boolean;
  }
): Promise<ImportResult> {
  let result: ImportResult | undefined;
  const run = async (tx: Tx) => {
    // Nobody may reply or edit between reading what is there and writing over it.
    await tx.execute(sql`lock table households, guests, events, rsvp_submissions, rsvp_answers, rsvp_event_choices, audit_log in share row exclusive mode`);
    // Without its corrections file, an import would put back everything it had settled.
    const [last] = await tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'import.run'))
      .orderBy(desc(schema.auditLog.id)).limit(1);
    if (!corrections && Number(last?.after?.corrections ?? 0) > 0) {
      throw new Error('The last import used a corrections file and this one has none, so it would undo those decisions. Pass the file with --corrections.');
    }
    // Households are written with their addresses, so the triggers from migration 0012 only copy them. Goes with them in 0013.
    await tx.execute(sql`select set_config('sargaux.moves_addresses', 'on', true)`);
    const importer = new Importer(tx, options.idMap);
    await importer.readEdits();
    await importer.checkIdMap(options.notInNotion ?? false);
    const rows = await importer.keepHouseholds(mappedRows, (id) => corrections?.guests.get(id)?.household !== undefined);
    // Earlier imports brought these in. They stay in Notion, which keeps them readable.
    await importer.hideGone(schema.planningPages, ['id'], []);
    for (const [name, table, key] of TABLES) {
      await importer.sync(table, key, rows[name] as Row[]);
      if (name !== 'households') await importer.hideGone(table, key, rows[name] as Row[]);
      if (name === 'guests') {
        // Only now have the guests moved, so only now is an old household known to be empty.
        const homes = new Set((await tx.select({ id: schema.guests.householdId }).from(schema.guests)).map((row) => row.id));
        await importer.hideGone(schema.households, ['id'], rows.households as Row[], (row) => homes.has(row.id as string));
      }
      if (name === 'events') {
        const current = await importer.submissions(rows.submissions, rows.answers);
        await importer.answers(rows.answers, current, new Date(data.exportedAt));
      }
    }
    for (const [id, { mergeInto }] of corrections?.days ?? []) await importer.leaveDay(id, mergeInto);
    if (importer.echoes.size) {
      importer.notes.push(`${importer.echoes.size} response pages in Notion are copies of submissions already here, so they were not added again.`);
    }
    if (importer.changedAnything()) {
      await tx.insert(schema.auditLog).values({
        channel: 'import', action: 'import.run', tableName: 'import', rowKey: options.exportName,
        before: null, after: { changes: importer.changes, corrections: corrected.length }, batchId: importer.batchId,
      });
    }
    const checks = await verifyImport(tx, data, importer.kept, { disagreements, corrections, echoes: importer.echoes });
    result = {
      committed: false, changes: importer.changes, conflicts: [...new Set(importer.conflicts)],
      hidden: importer.hidden, notes: importer.notes, checks,
    };
    if (!options.write || checks.some((check) => check.mismatches.length)) throw new Rollback();
  };
  try {
    await db.transaction(run);
    result!.committed = true;
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return result!;
}
