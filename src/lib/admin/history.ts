/** The audit log, one entry per change, in words. */
import { and, desc, eq, inArray, like, lt, max, or, type SQL } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { admins, auditLog } from '../../db/schema';
import { isOldAddressEdit, isTableName } from '../store/changes';
import type { Channel } from '../store/contract';
import { plural } from './format';
import { rowTitles, screenFor } from './rows';
import { editPath, fieldLabel, SCREENS, WEDDING_LABEL, type ScreenTable } from './tables';

export interface HistoryRow {
  label: string;
  /** Where the row can be opened, if it has a page. */
  href?: string;
  /** New rows have nothing to compare with. */
  added: boolean;
  changes: { label: string; before: string; after: string }[];
}

export interface HistoryItem {
  batchId: string;
  /** Pass as `before` to get the next page. */
  position: number;
  at: Date;
  who: string;
  what: string;
  rows: HistoryRow[];
  /** Rows changed beyond those listed. */
  more: number;
  canUndo: boolean;
  /** This change was itself undone. */
  undone: boolean;
}

const VIA: Record<Channel, string> = {
  website: 'on the website',
  admin: '',
  claude: 'through Claude',
  chatgpt: 'through ChatGPT',
  script: 'by a script',
  import: 'by the import from Notion',
};

const ACTIONS: Record<string, string> = {
  'rsvp.reply': 'Replied',
  'rsvp.record': 'Recorded a reply',
  'rsvp.nights': 'Changed nights at the Village',
  'rsvp.reset': 'Reset a reply',
  'household.split': 'Split a household',
  'household.merge': 'Merged households',
  'guest.disable': 'Withdrew an invitation',
  'guest.enable': 'Invited',
  'guest.update': 'Changed an email address',
  'guest.invite-sent': 'Marked a save-the-date as sent',
  undo: 'Undid a change',
  'access.link-created': 'Made a sign-in link',
  'access.passkey-added': 'Added a passkey',
  'access.passkey-revoked': 'Removed a passkey',
  'access.session-revoked': 'Signed out a device',
  'access.viewer-added': 'Let someone look at guests and RSVPs',
  'access.viewer-removed': 'Removed someone who could look',
  'access.app-connected': 'Connected an app',
  'access.app-disconnected': 'Disconnected an app',
  'import.run': 'Imported from Notion',
  'import.update': 'Imported from Notion',
};
const VERBS: Record<string, string> = { create: 'Added', update: 'Edited', 'update-many': 'Edited several', remove: 'Removed', restore: 'Restored' };

function describe(action: string): string {
  if (ACTIONS[action]) return ACTIONS[action];
  const [table, verb] = action.split('.');
  const screen = screenFor(table);
  return screen && VERBS[verb] ? `${VERBS[verb]}: ${SCREENS[screen].one}` : action;
}

/** Bookkeeping a person has no use for. */
const HIDDEN = new Set(['id', 'submissionId', 'householdId', 'mailingPlace', 'payload', 'guestId', 'eventId', 'wedding', 'answeredAt', 'ownerId']);
const OTHER_LABELS: Record<string, string> = {
  attending: 'Coming',
  stayingFriday: 'Staying Friday',
  stayingSaturday: 'Staying Saturday',
  removedAt: 'Removed',
  disabledNycAt: 'New York invitation withdrawn',
  disabledFranceAt: 'France invitation withdrawn',
  invitedNyc: 'Invited to New York',
  invitedFrance: 'Invited to France',
  status: 'Status',
  kind: 'Kind',
  receivedVia: 'Told us',
  // On guests until 3.3.3, so older entries still have them there.
  envelopeNames: 'Envelope lines',
  mailingAddress: 'Mailing address',
  apartment: 'Apartment',
  addressChecked: 'Address check',
};

const DATE_FLAGS = new Set(['removedAt', 'disabledNycAt', 'disabledFranceAt']);
const LONGEST = 300;

/** One stored value as a person would write it. */
export function say(value: unknown, column = ''): string {
  if (DATE_FLAGS.has(column)) return value ? 'Yes' : 'No';
  if (value === null || value === undefined || value === '') return 'empty';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (value === 'nyc' || value === 'france') return WEDDING_LABEL[value];
  if (Array.isArray(value)) return value.length > 0 ? value.map((item) => say(item)).join(', ') : 'empty';
  const written = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return written.length > LONGEST ? `${written.slice(0, LONGEST)}…` : written;
}

const ROWS_SHOWN = 12;

/** Columns that hold another row's ID, so history can name it. */
const refsOf = (screen: ScreenTable): Map<string, ScreenTable> =>
  new Map(SCREENS[screen].fields.flatMap((field) => (field.refers ? [[field.name, field.refers] as const] : [])));

type Entry = typeof auditLog.$inferSelect;

/** The rows an entry is about: a joined key names a guest and a wedding or an event. */
const partsOf = ({ rowKey }: Entry): string[] => rowKey.split(':');

export interface HistoryFilter {
  /** Only changes to this row, and for a guest their answers. */
  table?: ScreenTable;
  id?: string;
  before?: number;
  limit?: number;
}

export async function loadHistory({ table, id, before, limit = 30 }: HistoryFilter = {}): Promise<HistoryItem[]> {
  const db = getDb();
  const where: (SQL | undefined)[] = [];
  // Every key is a random ID, so the key alone says which row it is.
  if (id) where.push(table === 'guests' ? or(eq(auditLog.rowKey, id), like(auditLog.rowKey, `${id.replace(/[%_\\]/g, '')}:%`)) : eq(auditLog.rowKey, id));
  const position = max(auditLog.id);
  const batches = await db
    .select({ batchId: auditLog.batchId, position })
    .from(auditLog)
    .where(and(...where))
    .groupBy(auditLog.batchId)
    .having(before ? lt(position, before) : undefined)
    .orderBy(desc(position))
    .limit(limit);
  if (batches.length === 0) return [];

  const ids = batches.map((batch) => batch.batchId);
  const entries = await db.select().from(auditLog).where(inArray(auditLog.batchId, ids)).orderBy(auditLog.id);
  const undone = await db.selectDistinct({ id: auditLog.undoesBatchId }).from(auditLog).where(inArray(auditLog.undoesBatchId, ids));
  const undoneIds = new Set(undone.map((row) => row.id));
  const people = new Map((await db.select({ id: admins.id, name: admins.name }).from(admins)).map((row) => [row.id, row.name]));

  // Names for everything mentioned, one query per table.
  const wanted = new Map<ScreenTable, Set<string>>();
  const want = (screen: ScreenTable, rowId: string) => wanted.set(screen, (wanted.get(screen) ?? new Set()).add(rowId));
  for (const entry of entries) {
    const [first, second] = partsOf(entry);
    const screen = screenFor(entry.tableName);
    if (screen) want(screen, first);
    if (entry.tableName === 'rsvp_answers' || entry.tableName === 'rsvp_event_choices') want('guests', first);
    if (entry.tableName === 'rsvp_event_choices') want('events', second);
    if (entry.tableName === 'gift_guests') {
      want('gifts', first);
      want('guests', second);
    }
    if (entry.guestId) want('guests', entry.guestId);
    for (const [column, target] of screen ? refsOf(screen) : []) {
      for (const value of [entry.before?.[column], entry.after?.[column]]) if (typeof value === 'string') want(target, value);
    }
  }
  const titles = new Map<ScreenTable, Map<string, string>>();
  for (const [screen, rowIds] of wanted) titles.set(screen, await rowTitles(screen, [...rowIds]));
  const title = (screen: ScreenTable, rowId: string) => titles.get(screen)?.get(rowId) ?? `A ${SCREENS[screen].one}`;

  const toRow = (entry: Entry): HistoryRow => {
    const [first, second] = partsOf(entry);
    const screen = screenFor(entry.tableName);
    const added = entry.before === null;
    // Sign-in records hold only IDs. The headline says it all.
    if (!screen && !isTableName(entry.tableName)) return { label: entry.tableName.replaceAll('_', ' '), added, changes: [] };
    const refs = screen ? refsOf(screen) : new Map<string, ScreenTable>();
    const tell = (column: string, value: unknown) => {
      const target = refs.get(column);
      return target && typeof value === 'string' ? title(target, value) : say(value, column);
    };
    const columns = Object.keys(entry.after ?? {}).filter((column) => !HIDDEN.has(column));
    const changes = columns.flatMap((column) => {
      const values = { before: tell(column, entry.before?.[column]), after: tell(column, entry.after?.[column]) };
      // A new row lists only what was filled in.
      if (added && column !== 'attending' && (['empty', 'No'].includes(values.after) || column === 'sortOrder')) return [];
      return [{ label: (screen && fieldLabel(screen, column)) ?? OTHER_LABELS[column] ?? column, ...values }];
    });
    if (screen) return { label: title(screen, first), href: editPath(screen, first), added, changes };
    if (entry.tableName === 'rsvp_answers') {
      const wedding = second as keyof typeof WEDDING_LABEL;
      return { label: `${title('guests', first)}, ${WEDDING_LABEL[wedding]} reply`, href: editPath('guests', first), added, changes };
    }
    if (entry.tableName === 'rsvp_event_choices') {
      return { label: `${title('guests', first)}, ${title('events', second)}`, href: editPath('guests', first), added, changes };
    }
    if (entry.tableName === 'gift_guests') return { label: `${title('gifts', first)}, from ${title('guests', second)}`, added, changes };
    return { label: entry.tableName.replaceAll('_', ' '), added, changes };
  };

  const byBatch = Map.groupBy(entries, (entry) => entry.batchId);
  return batches.map(({ batchId, position: at }) => {
    const own = byBatch.get(batchId)!;
    const [first] = own;
    // The submission only repeats what the answers below it say.
    const shown = own.filter((entry) => entry.tableName !== 'rsvp_submissions');
    const person = first.adminId ? people.get(first.adminId) : first.guestId ? title('guests', first.guestId) : undefined;
    const via = VIA[first.channel];
    return {
      batchId,
      position: at as number,
      at: first.at,
      who: [person, via].filter(Boolean).join(' ') || 'Someone',
      what: describe(first.action),
      rows: shown.slice(0, ROWS_SHOWN).map(toRow),
      more: Math.max(0, shown.length - ROWS_SHOWN),
      canUndo:
        !undoneIds.has(batchId) &&
        !/^(access|import)\./.test(first.action) &&
        shown.length > 0 &&
        !shown.some(isOldAddressEdit) &&
        shown.every((entry) => isTableName(entry.tableName)),
      undone: undoneIds.has(batchId),
    };
  });
}

/** "Edited: guest. 3 rows." for the question before an undo. */
export const undoQuestion = (item: HistoryItem): string =>
  `Undo “${item.what}”? ${plural(item.rows.length + item.more, 'row goes', 'rows go')} back to how ${item.rows.length + item.more === 1 ? 'it was' : 'they were'}.`;
