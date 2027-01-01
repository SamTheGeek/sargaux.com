/**
 * Which edits need a second look, and what that look says. The endpoint refuses
 * these until it gets back the preview's fingerprint, so no screen can skip it.
 *
 * Wide edits: anything about an event that reaches guests, names and login
 * aliases, and removing a row.
 */
import { and, eq } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { rsvpEventChoices } from '../../db/schema';
import { hash, sameValue } from '../store/changes';
import type { ChangePreview } from '../store/contract';
import { StaleChangeError } from '../store/errors';
import { fullName } from '../store/snapshot';
import { plural } from './format';
import { loadPeople } from './people';
import { filesOf, getRow, rowTitle, sqlName, type Row } from './rows';
import { fieldLabel, SCREENS, WEDDING_LABEL, type ScreenTable } from './tables';

export type RecordOp = 'create' | 'update' | 'remove' | 'restore';

const NAME_COLUMNS = ['firstName', 'lastName', 'invitationTitle', 'aka'];
/** Everything about an event that guests can see. */
const EVENT_COLUMNS = [
  'name', 'nameFr', 'type', 'date', 'time', 'timeFr', 'startTime', 'duration', 'location', 'locationFr',
  'description', 'descriptionFr', 'showOnWebsite',
];

async function comingTo(eventId: string): Promise<number> {
  const rows = await getDb()
    .select({ guestId: rsvpEventChoices.guestId })
    .from(rsvpEventChoices)
    .where(and(eq(rsvpEventChoices.eventId, eventId), eq(rsvpEventChoices.attending, true)));
  const ids = new Set(rows.map((row) => row.guestId));
  return (await loadPeople()).filter((person) => person.counted && ids.has(person.id)).length;
}

function eventPreview(op: RecordOp, row: Row, changed: string[], next: Row, coming: number): { summary: string; warnings: string[] } | null {
  const name = `“${rowTitle('events', row)}”`;
  const wedding = WEDDING_LABEL[row.wedding as keyof typeof WEDDING_LABEL];
  const people = `${plural(coming, 'guest')} said yes to it`;
  const wasShown = row.showOnWebsite === true && !row.removedAt;
  const willShow = op === 'remove' ? false : op === 'restore' ? row.showOnWebsite === true : next.showOnWebsite === true;
  if (wasShown && !willShow) {
    return {
      summary: `Cancel ${name} (${wedding}). It leaves the RSVP form, the emails and every calendar at once.`,
      warnings: [`${people}. Their answers are kept, and showing it again brings it back. Nobody is told automatically.`],
    };
  }
  if (!wasShown && willShow) {
    return {
      summary: `Show ${name} (${wedding}) on the website. Everyone invited to ${wedding} can choose it.`,
      warnings: coming > 0 ? [`${people} before. It goes back into their calendars.`] : [],
    };
  }
  if (op !== 'update' || !willShow || !changed.some((column) => EVENT_COLUMNS.includes(column))) return null;
  return {
    summary: `Change ${name} for everyone invited to ${wedding}.`,
    warnings: [`${people}. Their calendars are updated, but nobody is told automatically.`],
  };
}

/** Null when the edit can simply be saved. Throws when the row has changed since `openedAt`. */
export async function previewRecord(
  op: RecordOp,
  table: ScreenTable,
  id: string,
  values: Row,
  openedAt?: Date
): Promise<ChangePreview | null> {
  if (op === 'create') return null;
  const row = await getRow(table, id);
  // Let the store explain what is wrong.
  if (!row) return null;
  const updatedAt = row.updatedAt as Date;
  if (openedAt && updatedAt.getTime() !== openedAt.getTime()) throw new StaleChangeError();

  const stored = Object.fromEntries(Object.entries(values).map(([column, value]) => [column, value === '' && row[column] === null ? null : value]));
  const changed = Object.keys(stored).filter((column) => !sameValue(row[column], stored[column]));
  const next = { ...row, ...stored };
  const rows: ChangePreview['rows'] = changed.map((column) => ({
    table: sqlName(table),
    key: id,
    label: fieldLabel(table, column) ?? column,
    before: row[column],
    after: stored[column],
  }));
  const title = rowTitle(table, row);

  let result: { summary: string; warnings: string[] } | null = null;
  const coming = table === 'events' ? await comingTo(id) : 0;
  if (table === 'events') result = eventPreview(op, row, changed, next, coming);
  if (table === 'guests' && changed.some((column) => NAME_COLUMNS.includes(column))) {
    type Named = Parameters<typeof fullName>[0];
    const renamed = fullName(row as Named) !== fullName(next as Named);
    result = {
      summary: `Change the name or login of ${title}.`,
      warnings: renamed ? ['If they are logged in now, they will have to log in again.'] : [],
    };
  }
  if (table === 'households' && changed.includes('envelopeNames')) {
    const lost = (row.envelopeNames as string[]).filter((line) => !(next.envelopeNames as string[]).includes(line));
    result = {
      summary: `Change the envelope lines of ${title}.`,
      warnings: lost.length > 0 ? [`Nobody can log in with ${lost.map((line) => `“${line}”`).join(' or ')} any more. If it was printed, keep it below the first line.`] : [],
    };
  }
  if (op === 'remove' && !result) {
    const files = SCREENS[table].files ? (await filesOf(table, id)).length : 0;
    result = {
      summary:
        table === 'guests'
          ? `Remove ${title} from the guest list. They leave every count and can no longer log in.`
          : `Remove “${title}”.`,
      warnings: [
        ...(table === 'guests' ? ['To take back an invitation, use “Withdraw invitation” instead.'] : []),
        ...(files > 0 ? [`It has ${plural(files, 'file entry', 'file entries')}. The files themselves are not touched.`] : []),
        'You can bring it back from the list of removed rows.',
      ],
    };
  }
  return result && { ...result, rows, fingerprint: hash([op, table, id, values, updatedAt, coming]) };
}
