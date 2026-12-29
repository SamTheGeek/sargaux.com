/**
 * Decisions Sam and Margaux made about the Notion data, applied on every import
 * so that running it again can't undo them.
 *
 * They live in `scripts/input/import-corrections.json` (gitignored, because it
 * names guests). Everything except `decidedOn` is optional, and anything
 * misspelt or unknown stops the import:
 *
 *   {
 *     "decidedOn": "2026-12-28",
 *     "guests": {
 *       "<Notion guest ID>": {
 *         "comment": "Shown in the report. Not stored.",
 *         "invited": { "nyc": true, "france": false },
 *         "household": "<ID of a guest whose household they belong in>",
 *         "isBaby": true,
 *         "isStaff": true,
 *         "isChild": false,
 *         "answers": {
 *           "nyc": {
 *             "attending": true,
 *             "eventIds": ["<Notion event ID>"],
 *             "receivedVia": "in person",
 *             "receivedOn": "2026-09-20",
 *             "note": "Stored on the reply, for Sam and Margaux only."
 *           },
 *           "france": { "attending": null }
 *         }
 *       },
 *       "<another guest ID>": { "remove": "Entered twice" }
 *     },
 *     "nycExpenses": {
 *       "change": { "<Notion expense ID>": { "unitPrice": 95, "status": "Done", "note": "As paid" } },
 *       "add": { "any-fixed-key": { "name": "Service", "category": "Staff", "unitPrice": 400 } },
 *       "remove": { "<Notion expense ID>": "Why" }
 *     },
 *     "days": {
 *       "<Notion day ID>": { "mergeInto": "<Notion day ID>", "reason": "The same day" }
 *     }
 *   }
 *
 * - `household` moves only this guest. Their earlier replies stay in the history
 *   of the household that sent them, and their own answers move with them. The
 *   guest pointed at can't be moved or removed too.
 * - `remove` stores the guest hidden, with no answers. It takes nothing else
 *   but a comment.
 * - An answer is for this guest alone. The rest of the household keep theirs, or
 *   stay "not replied".
 * - `attending: null` means "has not replied", whatever Notion suggests.
 * - Without `eventIds`, someone attending goes to every Core event. France
 *   answers may also have `stayingFriday` and `stayingSaturday`.
 * - `receivedVia` is needed for a yes or a no. Without `receivedOn`, the reply
 *   is dated `decidedOn`.
 * - Expense fields: name, category, day, status, unitPrice, contractQty,
 *   perGuestPrice, adultOnly, childOnly, excluded, paidDirectly, dueDate, note.
 *   A note is added below the notes from Notion. A removed line is stored hidden.
 *
 * - `mergeInto` moves everything on a day (its events and expenses) to another
 *   day of the same wedding, and hides the empty one.
 *
 * A decided answer replaces the reply in Notion, unless that reply was sent
 * after the `decidedOn` day. Edits and newer replies on the new site still win.
 */
import { RECEIVED_VIA } from '../../db/schema';
import type { Wedding } from '../store/contract';
import { stableId } from './ids';

export const DEFAULT_CORRECTIONS = 'scripts/input/import-corrections.json';

export interface CorrectedAnswer {
  /** Null = has not replied. */
  attending: boolean | null;
  eventIds: string[];
  stayingFriday: boolean;
  stayingSaturday: boolean;
  receivedVia: (typeof RECEIVED_VIA)[number] | null;
  repliedAt: Date;
  note: string;
}
export interface CorrectedGuest {
  comment: string;
  invited: Partial<Record<Wedding, boolean>>;
  /** Move into this guest's household. */
  household?: string;
  /** Why they are removed. */
  remove?: string;
  /** `isBaby`, `isChild` and `isStaff` (can log in, never counted). */
  flags: { isBaby?: boolean; isChild?: boolean; isStaff?: boolean };
  answers: Partial<Record<Wedding, CorrectedAnswer>>;
}
/** Stored column → value. */
export type ExpenseFields = Record<string, string | number | boolean | null>;
export interface Corrections {
  decidedAt: Date;
  /** A Notion reply after this moment is newer than the decision. */
  cutoff: Date;
  guests: Map<string, CorrectedGuest>;
  /** Day → the day it became part of. */
  days: Map<string, { mergeInto: string; reason: string }>;
  expenses: {
    change: Map<string, { fields: ExpenseFields; note: string }>;
    add: Map<string, { fields: ExpenseFields; note: string }>;
    remove: Map<string, string>;
  };
}
/** What names and IDs in the file may refer to. */
export interface Known {
  guests: { id?: string }[];
  days: { id?: string; name: string; wedding: Wedding }[];
  events: { id?: string; type?: string; wedding: Wedding }[];
  categories: { id?: string; name: string }[];
  expenses: { id?: string; wedding: Wedding }[];
}

const WEDDINGS = ['nyc', 'france'] as const;
type Json = Record<string, unknown>;

export function readCorrections(input: unknown, known: Known): Corrections {
  const fail = (where: string, problem: string): never => {
    throw new Error(`Corrections file, ${where}: ${problem}`);
  };
  const object = (value: unknown, where: string, allowed?: readonly string[]): Json => {
    if (value === undefined) return {};
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(where, 'must be an object.');
    const unknown = allowed && Object.keys(value).filter((key) => !allowed.includes(key));
    if (unknown?.length) fail(where, `unknown "${unknown.join('", "')}". Use: ${allowed!.join(', ')}.`);
    return value as Json;
  };
  const string = (value: unknown, where: string): string => (typeof value === 'string' ? value : fail(where, 'must be text.'));
  const words = (value: unknown, where: string) => (value === undefined ? '' : string(value, where));
  const boolean = (value: unknown, where: string): boolean =>
    typeof value === 'boolean' ? value : fail(where, 'must be true or false.');
  const list = (value: unknown, where: string): string[] =>
    Array.isArray(value) ? [...new Set(value.map((item) => string(item, where)))] : fail(where, 'must be a list.');
  const date = (value: unknown, where: string): string => {
    const out = string(value, where);
    const parsed = new Date(`${out}T12:00:00Z`);
    if (Number.isNaN(Number(parsed)) || parsed.toISOString().slice(0, 10) !== out) fail(where, 'must be a date such as 2026-12-28.');
    return out;
  };
  const noon = (value: string) => new Date(`${value}T12:00:00.000Z`);

  const file = object(input, 'top level', ['decidedOn', 'guests', 'nycExpenses', 'days']);
  const decidedOn = date(file.decidedOn, 'decidedOn');

  const dayId = (wedding: Wedding, name: string, where: string): string => {
    const found = known.days.filter((day) => day.wedding === wedding && (day.id === name || day.name === name));
    return found.length === 1 ? found[0].id! : fail(where, `${found.length || 'no'} days match "${name}".`);
  };

  const answer = (value: unknown, wedding: Wedding, where: string): CorrectedAnswer => {
    const from = object(value, where, [
      'attending', 'eventIds', 'receivedVia', 'receivedOn', 'note', ...(wedding === 'france' ? ['stayingFriday', 'stayingSaturday'] : []),
    ]);
    const base = { eventIds: [], stayingFriday: false, stayingSaturday: false, note: words(from.note, `${where}, note`) };
    if (from.attending === null) {
      const extra = Object.keys(from).filter((key) => key !== 'attending' && key !== 'note');
      if (extra.length) fail(where, `"attending": null can't have ${extra.join(', ')}.`);
      return { ...base, attending: null, receivedVia: null, repliedAt: noon(decidedOn) };
    }
    const attending = boolean(from.attending, `${where}, attending`);
    const receivedVia = RECEIVED_VIA.find((way) => way === from.receivedVia && way !== 'website');
    if (!receivedVia) fail(where, `receivedVia must be one of: ${RECEIVED_VIA.filter((way) => way !== 'website').join(', ')}.`);
    const here = known.events.filter((event) => event.wedding === wedding);
    const eventIds = from.eventIds === undefined
      ? here.filter((event) => attending && event.type === 'Core').map((event) => event.id!)
      : list(from.eventIds, `${where}, eventIds`);
    for (const id of eventIds) if (!here.some((event) => event.id === id)) fail(where, `${id} is not an event of this wedding.`);
    const stayingFriday = from.stayingFriday !== undefined && boolean(from.stayingFriday, `${where}, stayingFriday`);
    const stayingSaturday = from.stayingSaturday !== undefined && boolean(from.stayingSaturday, `${where}, stayingSaturday`);
    if (!attending && (eventIds.length || stayingFriday || stayingSaturday)) fail(where, "someone who isn't attending can't have events or nights.");
    return {
      ...base, attending, eventIds, stayingFriday, stayingSaturday, receivedVia: receivedVia!,
      repliedAt: noon(from.receivedOn === undefined ? decidedOn : date(from.receivedOn, `${where}, receivedOn`)),
    };
  };

  const guests = new Map<string, CorrectedGuest>();
  for (const [id, value] of Object.entries(object(file.guests, 'guests'))) {
    const where = `guest ${id}`;
    if (!known.guests.some((guest) => guest.id === id)) fail(where, 'is not in the export.');
    const from = object(value, where, ['comment', 'household', 'remove', 'isBaby', 'isChild', 'isStaff', 'invited', 'answers']);
    const parts = { invited: object(from.invited, where, WEDDINGS), answers: object(from.answers, where, WEDDINGS) };
    const guest: CorrectedGuest = { comment: words(from.comment, where), invited: {}, flags: {}, answers: {} };
    if (from.remove !== undefined) {
      guest.remove = string(from.remove, `${where}, remove`).trim() || fail(`${where}, remove`, 'needs a reason.');
      const extra = Object.keys(from).filter((key) => key !== 'remove' && key !== 'comment');
      if (extra.length) fail(where, `is removed, so can't also have ${extra.join(', ')}.`);
    }
    if (from.household !== undefined) {
      guest.household = string(from.household, `${where}, household`);
      if (guest.household === id) fail(where, 'household must be another guest.');
      if (!known.guests.some((row) => row.id === guest.household)) fail(where, `household ${guest.household} is not a guest in the export.`);
    }
    for (const flag of ['isBaby', 'isChild', 'isStaff'] as const) if (from[flag] !== undefined) guest.flags[flag] = boolean(from[flag], `${where}, ${flag}`);
    for (const wedding of WEDDINGS) {
      if (parts.invited[wedding] !== undefined) guest.invited[wedding] = boolean(parts.invited[wedding], `${where}, invited`);
      if (parts.answers[wedding] !== undefined) guest.answers[wedding] = answer(parts.answers[wedding], wedding, `${where}, ${wedding} answer`);
    }
    guests.set(id, guest);
  }

  for (const [id, { household }] of guests) {
    const target = household && guests.get(household);
    if (target && target.household) fail(`guest ${id}`, `household points at ${household}, who is being moved too. Point at someone who stays.`);
    if (target && target.remove) fail(`guest ${id}`, `household points at ${household}, who is removed.`);
  }

  const TEXT = ['name', 'status'];
  const NUMBERS = ['unitPrice', 'contractQty', 'paidDirectly'];
  const FLAGS = ['perGuestPrice', 'adultOnly', 'childOnly', 'excluded'];
  const expense = (value: unknown, where: string) => {
    const { note, ...from } = object(value, where, [...TEXT, ...NUMBERS, ...FLAGS, 'category', 'day', 'dueDate', 'note']);
    const fields: ExpenseFields = {};
    for (const [key, item] of Object.entries(from)) {
      const at = `${where}, ${key}`;
      if (TEXT.includes(key)) fields[key] = string(item, at);
      else if (FLAGS.includes(key)) fields[key] = boolean(item, at);
      else if (NUMBERS.includes(key)) fields[key] = item === null || (typeof item === 'number' && Number.isFinite(item)) ? item : fail(at, 'must be a number.');
      else if (key === 'dueDate') fields.dueDate = item === null ? null : date(item, at);
      else if (key === 'day') fields.dayId = item === null ? null : dayId('nyc', string(item, at), at);
      else {
        const name = item === null ? null : string(item, at).trim();
        const category = known.categories.find((one) => one.name.trim() === name || one.id === name);
        if (name !== null && !category) fail(at, `no category "${name}".`);
        fields.categoryId = category?.id ?? null;
      }
    }
    return { fields, note: words(note, where) };
  };
  const lines = object(file.nycExpenses, 'nycExpenses', ['change', 'add', 'remove']);
  const existing = (id: string) => {
    if (!known.expenses.some((row) => row.id === id && row.wedding === 'nyc')) fail(`expense ${id}`, 'is not a New York expense in the export.');
    return id;
  };
  const change = new Map(
    Object.entries(object(lines.change, 'nycExpenses.change')).map(([id, value]) => [existing(id), expense(value, `expense ${id}`)])
  );
  const add = new Map(
    Object.entries(object(lines.add, 'nycExpenses.add')).map(([key, value]) => {
      const item = expense(value, `new expense "${key}"`);
      if (!item.fields.name) fail(`new expense "${key}"`, 'needs a name.');
      return [stableId('correction-expense', key), item];
    })
  );
  const remove = new Map(
    Object.entries(object(lines.remove, 'nycExpenses.remove')).map(([id, why]) => [existing(id), string(why, `expense ${id}`)])
  );
  for (const id of remove.keys()) if (change.has(id)) fail(`expense ${id}`, "can't be both changed and removed.");

  const days = new Map(
    Object.entries(object(file.days, 'days')).map(([id, value]) => {
      const where = `day ${id}`;
      const from = object(value, where, ['mergeInto', 'reason']);
      const mergeInto = string(from.mergeInto, `${where}, mergeInto`);
      const [source, target] = [id, mergeInto].map(
        (one) => known.days.find((day) => day.id === one) ?? fail(where, `${one} is not a day in the export.`)
      );
      if (id === mergeInto) fail(where, "can't be merged into itself.");
      if (source.wedding !== target.wedding) fail(where, 'the two days belong to different weddings.');
      return [id, { mergeInto, reason: string(from.reason, `${where}, reason`).trim() || fail(where, 'needs a reason.') }] as const;
    })
  );
  for (const [id, { mergeInto }] of days) if (days.has(mergeInto)) fail(`day ${id}`, `${mergeInto} is being merged too. Point at the day that stays.`);

  return {
    decidedAt: noon(decidedOn),
    cutoff: new Date(`${decidedOn}T23:59:59.999Z`),
    guests,
    days,
    expenses: { change, add, remove },
  };
}
