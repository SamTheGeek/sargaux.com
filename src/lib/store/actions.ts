/**
 * The guest actions shared by `/admin` and MCP: record, reset, split, merge, disable
 * and enable, plus undo for any audited change. See "Guest actions" in
 * docs/plans/2026-12-28-notion-to-postgres.md.
 *
 * Preview and apply run the same `plan`, so a preview can't promise something
 * apply doesn't do. Answers belong to each guest, so splitting and merging only
 * move people between households and never touch an answer.
 */
import { envelopeLine, withFirstLine } from '../envelope-line';
import { normalize } from '../normalize';
import { isStorableText } from '../text';
import { and, asc, eq, gt, inArray, ne } from 'drizzle-orm';
import { getDb, type Tx } from '../../db/client';
import { auditLog, guests, RECEIVED_VIA, rsvpAnswers } from '../../db/schema';
import {
  fromJson,
  hash,
  isTableName,
  isUuid,
  lockRow,
  notRemoved,
  readGuests,
  readHouseholds,
  runBatch,
  sameValue,
  isOldAddressEdit,
  MOVED_COLUMNS,
  TABLES,
  toJson,
  type ChangeBatch,
  type GuestRow,
  type HouseholdRow,
  type Row,
  type TableName,
} from './changes';
import type { Actor, ChangePreview, MergeChoices, ChangeResult, GuestActionInput, GuestActions, RecordedAnswer, Wedding } from './contract';
import { refuseOver } from './over';
import { InvalidChangeError, StaleChangeError } from './errors';
import { nycRsvpsClosed } from './flags';
import { disabledWeddings, fullName, WEDDINGS } from './snapshot';
import { isWedding, readAnswers, recordAnswers, resetAnswers, shownEvents, type FullAnswer } from './submit';

const NYC_CLOSED = "NYC RSVPs are closed, so they can't reply again.";
const WEDDING_NAME: Record<Wedding, string> = { nyc: 'NYC', france: 'France' };

interface Plan {
  summary: string;
  warnings: string[];
  rows: ChangePreview['rows'];
  choices?: ChangePreview['choices'];
  /** Every row the change depends on. */
  depends: unknown[];
  execute(batch: ChangeBatch): Promise<void>;
}

const names = (rows: GuestRow[]): string => rows.map(fullName).join(', ');
const disabledColumn = (wedding: Wedding) => (wedding === 'nyc' ? 'disabledNycAt' : 'disabledFranceAt');
const invitedColumn = (wedding: Wedding) => (wedding === 'nyc' ? 'invitedNyc' : 'invitedFrance');
const isInvited = (row: GuestRow, wedding: Wedding) => (wedding === 'nyc' ? row.invitedNyc : row.invitedFrance);

function uniqueIds(ids: unknown, what: string): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new InvalidChangeError(`Choose at least one ${what}.`);
  if (!ids.every(isUuid)) throw new InvalidChangeError(`That isn't a valid ${what} ID.`);
  return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}

function plainText(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.length > max || !isStorableText(value)) {
    throw new InvalidChangeError(`The ${what} must be plain text of at most ${max} characters.`);
  }
  return value.trim();
}

/** Empty means "work it out". */
const optionalLine = (value: unknown): string | undefined =>
  value === undefined ? undefined : plainText(value, 'envelope line', 300).replace(/\s+/g, ' ') || undefined;

function normalizeAnswer(answer: RecordedAnswer, wedding: Wedding): RecordedAnswer {
  const { attending, eventIds, stayingFriday, stayingSaturday } = answer;
  if (typeof attending !== 'boolean') throw new InvalidChangeError('Say for each person whether they are attending.');
  if ([stayingFriday, stayingSaturday].some((night) => night !== undefined && typeof night !== 'boolean')) {
    throw new InvalidChangeError('A night must be true or false.');
  }
  if ((stayingFriday || stayingSaturday) && !(attending && wedding === 'france')) {
    throw new InvalidChangeError('Only someone attending France can stay the night.');
  }
  if (!attending && eventIds?.length) throw new InvalidChangeError("Someone who isn't attending can't be coming to an event.");
  if (attending && eventIds?.length === 0) {
    throw new InvalidChangeError("Choose at least one event, or record them as not attending.");
  }
  return {
    guestId: answer.guestId.toLowerCase(),
    attending,
    eventIds: attending && eventIds ? uniqueIds(eventIds, 'event') : undefined,
    // Nothing to say about nights in New York.
    stayingFriday: wedding === 'france' ? stayingFriday : undefined,
    stayingSaturday: wedding === 'france' ? stayingSaturday : undefined,
  };
}

/** The site's days are New York's, as for the event cutoff. */
const dayInNewYork = (date: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date);

function receivedDate(value: unknown): string {
  const time = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time) || !new Date(time).toISOString().startsWith(value as string)) {
    throw new InvalidChangeError('The date must look like 2027-01-31.');
  }
  // Today, wherever they are.
  if (time > Date.now() + 14 * 60 * 60 * 1000) throw new InvalidChangeError("The date can't be in the future.");
  return value as string;
}

/** Checks the input, which may come from an AI, and puts it in one fixed form. */
function normalizeInput(input: GuestActionInput): GuestActionInput {
  switch (input.action) {
    case 'rsvp.record': {
      if (!isWedding(input.wedding)) throw new InvalidChangeError('Choose NYC or France.');
      if (!RECEIVED_VIA.includes(input.receivedVia) || (input.receivedVia as string) === 'website') {
        throw new InvalidChangeError('Say how they told you: in person, phone, text, email, mail or other.');
      }
      if (!Array.isArray(input.answers)) throw new InvalidChangeError('Choose at least one guest.');
      const ids = uniqueIds(input.answers.map((answer) => answer?.guestId), 'guest');
      if (ids.length !== input.answers.length) throw new InvalidChangeError('Someone is listed twice.');
      return {
        action: input.action,
        wedding: input.wedding,
        answers: input.answers.map((answer) => normalizeAnswer(answer, input.wedding)).sort((a, b) => (a.guestId < b.guestId ? -1 : 1)),
        receivedVia: input.receivedVia,
        receivedOn: input.receivedOn ? receivedDate(input.receivedOn) : undefined,
        note: input.note === undefined ? undefined : plainText(input.note, 'note', 10_000),
      };
    }
    case 'rsvp.nights': {
      if (!Array.isArray(input.nights)) throw new InvalidChangeError('Choose at least one guest.');
      const ids = uniqueIds(input.nights.map((one) => one?.guestId), 'guest');
      if (ids.length !== input.nights.length) throw new InvalidChangeError('Someone is listed twice.');
      const nights = input.nights.map(({ guestId, stayingFriday, stayingSaturday }) => {
        if (typeof stayingFriday !== 'boolean' || typeof stayingSaturday !== 'boolean') {
          throw new InvalidChangeError('Say for each night whether they are staying.');
        }
        return { guestId: guestId.toLowerCase(), stayingFriday, stayingSaturday };
      });
      return { action: input.action, nights: nights.sort((a, b) => (a.guestId < b.guestId ? -1 : 1)) };
    }
    case 'rsvp.reset':
      if (!isWedding(input.wedding)) throw new InvalidChangeError('Choose NYC or France.');
      return { action: input.action, guestIds: uniqueIds(input.guestIds, 'guest'), wedding: input.wedding };
    case 'household.split':
      return {
        action: input.action,
        householdId: uniqueIds([input.householdId], 'household')[0],
        guestIds: uniqueIds(input.guestIds, 'guest'),
        label: plainText(input.label ?? '', 'household name', 200),
        stayingLine: optionalLine(input.stayingLine),
        leavingLine: optionalLine(input.leavingLine),
      };
    case 'household.merge': {
      const [into] = uniqueIds([input.intoHouseholdId], 'household');
      const others = uniqueIds(input.householdIds, 'household').filter((id) => id !== into);
      if (others.length === 0) throw new InvalidChangeError('Choose another household to merge in.');
      const addressFrom = input.addressFrom === undefined ? undefined : uniqueIds([input.addressFrom], 'household')[0];
      return { action: input.action, intoHouseholdId: into, householdIds: others, envelopeLine: optionalLine(input.envelopeLine), addressFrom };
    }
    case 'guest.disable':
    case 'guest.enable': {
      const weddings = WEDDINGS.filter((wedding) => input.weddings?.includes(wedding));
      if (weddings.length === 0) throw new InvalidChangeError('Choose NYC, France or both.');
      return { action: input.action, guestIds: uniqueIds(input.guestIds, 'guest'), weddings };
    }
    default:
      throw new InvalidChangeError('Unknown action.');
  }
}

/** The guests, held together with their households. All must exist. */
async function requireGuests(tx: Tx, ids: string[], lock: boolean): Promise<GuestRow[]> {
  const where = and(inArray(guests.id, ids), notRemoved)!;
  const before = await readGuests(tx, where, false);
  await readHouseholds(tx, [...new Set(before.map((row) => row.householdId))], lock);
  const rows = await readGuests(tx, where, lock);
  if (rows.length !== ids.length) throw new InvalidChangeError('One of those guests no longer exists.');
  // Someone moved household between the two reads, so the wrong one is held.
  if (rows.some((row, i) => row.householdId !== before[i]?.householdId)) throw new StaleChangeError();
  return rows;
}

async function requireHouseholds(tx: Tx, ids: string[], lock: boolean): Promise<HouseholdRow[]> {
  const rows = await readHouseholds(tx, ids, lock);
  if (rows.length !== ids.length || rows.some((row) => row.removedAt)) {
    throw new InvalidChangeError('That household no longer exists.');
  }
  return rows;
}

const PLANS: { [A in GuestActionInput['action']]: (tx: Tx, input: Extract<GuestActionInput, { action: A }>, lock: boolean) => Promise<Plan> } = {
  async 'rsvp.record'(tx, input, lock) {
    const { wedding } = input;
    const rows = await requireGuests(tx, input.answers.map((answer) => answer.guestId), lock);
    const barred = rows.filter((row) => !isInvited(row, wedding) || disabledWeddings(row).includes(wedding));
    if (barred.length > 0) {
      throw new InvalidChangeError(`Not invited to ${WEDDING_NAME[wedding]}: ${names(barred)}. Nothing was recorded.`);
    }
    const household = await readGuests(tx, and(inArray(guests.householdId, rows.map((row) => row.householdId)), notRemoved)!, lock);
    const events = await shownEvents(tx, wedding);
    const { answers, choices } = await readAnswers(tx, household.map((row) => row.id), wedding);
    const eventNames = (ids: string[]) => events.filter((event) => ids.includes(event.id)).map((event) => event.name).sort();

    const recorded: FullAnswer[] = rows.map((guest) => {
      const answer = input.answers.find((item) => item.guestId === guest.id)!;
      const unknown = answer.eventIds?.find((id) => !events.some((event) => event.id === id));
      if (unknown) throw new InvalidChangeError(`That isn't one of the ${WEDDING_NAME[wedding]} events: ${unknown}`);
      const core = events.filter((event) => event.type === 'Core').map((event) => event.id);
      const before = answers.get(guest.id);
      // Not mentioned means not changed, unless they aren't coming.
      const night = (told: boolean | undefined, known: unknown) => answer.attending && (told ?? known === true);
      return {
        guest,
        attending: answer.attending,
        eventIds: answer.attending ? (answer.eventIds ?? core) : [],
        stayingFriday: night(answer.stayingFriday, before?.stayingFriday),
        stayingSaturday: night(answer.stayingSaturday, before?.stayingSaturday),
      };
    });

    const answered = rows.filter((row) => typeof answers.get(row.id)?.attending === 'boolean');
    // Some answers came from Notion without a reply: events they were coming to, or a "no" by phone.
    const everReplied = new Set(
      (await tx.select({ id: rsvpAnswers.guestId }).from(rsvpAnswers).where(inArray(rsvpAnswers.guestId, rows.map((row) => row.id)))).map((row) => row.id)
    );
    const saidNo = (row: GuestRow) => row.notionRsvpStatus === 'Declined' && !everReplied.has(row.id);
    const chosenBy = (row: GuestRow) => choices.filter((choice) => choice.guestId === row.id && choice.attending).map((choice) => choice.eventId);
    const attendingBefore = (row: GuestRow): boolean | null => {
      const known = answers.get(row.id)?.attending;
      if (typeof known === 'boolean') return known;
      return chosenBy(row).length > 0 ? true : saidNo(row) ? false : null;
    };
    const replaced = rows.filter((row) => attendingBefore(row) !== null);
    const warnings = replaced.length > 0 ? [`Replaces the answer already on record for ${names(replaced)}.`] : [];
    const { receivedOn } = input;
    const newer = answered.filter((row) => receivedOn && dayInNewYork(answers.get(row.id)!.answeredAt as Date) > receivedOn);
    if (newer.length > 0) warnings.push(`The answer on record is newer than ${receivedOn}: ${names(newer)}.`);

    const describe = (attending: boolean | null, ids: string[], friday: unknown, saturday: unknown) => ({
      attending,
      events: eventNames(ids),
      ...(wedding === 'france' ? { stayingFriday: friday === true, stayingSaturday: saturday === true } : {}),
    });
    return {
      summary: `Record the ${WEDDING_NAME[wedding]} RSVP of ${names(rows)}, given ${input.receivedVia === 'in person' ? 'in person' : `by ${input.receivedVia === 'other' ? 'other means' : input.receivedVia}`}. Nobody else's answer changes and no email is sent.`,
      warnings,
      rows: recorded.map(({ guest, attending, eventIds, stayingFriday, stayingSaturday }) => {
        const before = answers.get(guest.id);
        return {
          table: 'rsvp_answers',
          key: `${guest.id}:${wedding}`,
          label: fullName(guest),
          before: before || attendingBefore(guest) !== null ? describe(attendingBefore(guest), chosenBy(guest), before?.stayingFriday, before?.stayingSaturday) : null,
          after: describe(attending, eventIds, stayingFriday, stayingSaturday),
        };
      }),
      depends: [
        household,
        household.map((row) => answers.get(row.id) ?? null),
        choices.sort((a, b) => (a.guestId + a.eventId < b.guestId + b.eventId ? -1 : 1)),
        events,
      ],
      async execute(batch) {
        await recordAnswers(batch, input, recorded, household);
      },
    };
  },

  async 'rsvp.nights'(tx, { nights }, lock) {
    const wedding = 'france';
    const rows = await requireGuests(tx, nights.map((one) => one.guestId), lock);
    const household = await readGuests(tx, and(inArray(guests.householdId, rows.map((row) => row.householdId)), notRemoved)!, lock);
    const { answers, choices } = await readAnswers(tx, household.map((row) => row.id), wedding);
    // Cancelled events included, so their choices survive if the event comes back.
    const chosenBy = (row: GuestRow) => choices.filter((choice) => choice.guestId === row.id && choice.attending).map((choice) => choice.eventId);
    // Some answers came from Notion as events they were coming to, without a reply.
    const isComing = (row: GuestRow) =>
      isInvited(row, wedding) && !disabledWeddings(row).includes(wedding) && (answers.get(row.id)?.attending ?? chosenBy(row).length > 0);
    const absent = rows.filter((row) => !isComing(row));
    if (absent.length > 0) {
      throw new InvalidChangeError(`Not recorded as coming to France: ${names(absent)}. Record their reply first.`);
    }
    const recorded = rows.map((guest): FullAnswer => {
      const { stayingFriday, stayingSaturday } = nights.find((one) => one.guestId === guest.id)!;
      return { guest, attending: true, eventIds: chosenBy(guest), stayingFriday, stayingSaturday };
    });
    const say = (friday: unknown, saturday: unknown, neither: string) =>
      [friday && 'Friday', saturday && 'Saturday'].filter(Boolean).join(' and ') || neither;
    return {
      summary: `Change the nights at the Village for ${names(rows)}. The rest of their reply stays the same and no email is sent.`,
      warnings: [],
      rows: recorded.map(({ guest, stayingFriday, stayingSaturday }) => {
        const before = answers.get(guest.id);
        return {
          table: 'rsvp_answers',
          key: `${guest.id}:${wedding}`,
          label: fullName(guest),
          before: say(before?.stayingFriday, before?.stayingSaturday, 'no nights recorded'),
          after: say(stayingFriday, stayingSaturday, 'not staying'),
        };
      }),
      depends: [
        household,
        household.map((row) => answers.get(row.id) ?? null),
        choices.sort((a, b) => (a.guestId + a.eventId < b.guestId + b.eventId ? -1 : 1)),
      ],
      async execute(batch) {
        const told = recorded.map(({ guest, ...answer }) => ({ guestId: guest.id, ...answer }));
        await recordAnswers(batch, { action: 'rsvp.record', wedding, answers: told, receivedVia: 'other', note: 'Only the nights were changed.' }, recorded, household);
      },
    };
  },

  async 'rsvp.reset'(tx, { guestIds, wedding }, lock) {
    const rows = await requireGuests(tx, guestIds, lock);
    const { answers, choices } = await readAnswers(tx, guestIds, wedding);
    const answered = rows.filter((row) => typeof answers.get(row.id)?.attending === 'boolean');
    const silent = rows.filter((row) => !answered.includes(row));
    const warnings: string[] = [];
    if (wedding === 'nyc' && nycRsvpsClosed()) warnings.push(NYC_CLOSED);
    if (silent.length > 0) warnings.push(`No ${WEDDING_NAME[wedding]} reply to reset: ${names(silent)}.`);
    return {
      summary: `Reset the ${WEDDING_NAME[wedding]} RSVP of ${names(rows)}. They will count as not replied.`,
      warnings,
      rows: answered.map((row) => ({
        table: 'rsvp_answers',
        key: `${row.id}:${wedding}`,
        label: fullName(row),
        before: { attending: answers.get(row.id)!.attending },
        after: { attending: null },
      })),
      depends: [
        rows,
        rows.map((row) => answers.get(row.id) ?? null),
        choices.sort((a, b) => (a.guestId + a.eventId < b.guestId + b.eventId ? -1 : 1)),
      ],
      async execute(batch) {
        await resetAnswers(batch, rows, wedding);
      },
    };
  },

  async 'household.split'(tx, { householdId, guestIds, label, stayingLine, leavingLine }, lock) {
    const [household] = await requireHouseholds(tx, [householdId], lock);
    const members = await readGuests(tx, and(eq(guests.householdId, householdId), notRemoved)!, lock);
    const leaving = members.filter((row) => guestIds.includes(row.id));
    const staying = members.filter((row) => !guestIds.includes(row.id));
    if (leaving.length !== guestIds.length) {
      throw new InvalidChangeError('Someone chosen is not in this household.');
    }
    if (staying.length === 0) throw new InvalidChangeError('At least one person must stay in the household.');
    const old = household.envelopeNames;
    const lines = {
      staying: withFirstLine(stayingLine ?? envelopeLine(staying), old),
      leaving: withFirstLine(leavingLine ?? envelopeLine(leaving), old),
    };
    return {
      summary: `Move ${names(leaving)} into their own household. ${names(staying)} stay. Everyone keeps their answers.`,
      warnings: [
        ...(household.mailingAddress ? ['The new household starts with the same mailing address. Check that it is right for them.'] : []),
        ...(old.length > 0 ? ['Everyone can still log in with the lines already printed.'] : []),
      ],
      rows: [
        ...leaving.map((row) => ({
          table: 'guests',
          key: row.id,
          label: fullName(row),
          before: { householdId },
          after: { householdId: 'new household' },
        })),
        { table: 'households', key: householdId, label: `New envelopes to ${names(staying)}`, before: old[0] ?? '', after: lines.staying[0] ?? '', asked: true },
        { table: 'households', key: 'new household', label: `New envelopes to ${names(leaving)}`, before: old[0] ?? '', after: lines.leaving[0] ?? '', asked: true },
      ],
      choices: { kind: 'split', stayingLine: lines.staying[0] ?? '', leavingLine: lines.leaving[0] ?? '' },
      depends: [household, members],
      async execute(batch) {
        const { mailingAddress, mailingPlace, apartment, addressChecked } = household;
        const created = await batch.insert('households', { label: label ?? '', envelopeNames: lines.leaving, mailingAddress, mailingPlace, apartment, addressChecked });
        await batch.update('households', household, { envelopeNames: lines.staying });
        for (const row of leaving) await batch.update('guests', row, { householdId: created.id });
      },
    };
  },

  async 'household.merge'(tx, { intoHouseholdId, householdIds, ...chosen }, lock) {
    const households = await requireHouseholds(tx, [intoHouseholdId, ...householdIds].sort(), lock);
    // Removed guests move too, or restoring one later would put them in a household that is gone.
    const everyone = await readGuests(tx, inArray(guests.householdId, households.map((row) => row.id)), lock);
    const moving = everyone.filter((row) => row.householdId !== intoHouseholdId);
    const present = everyone.filter((row) => !row.removedAt);

    const into = households.find((row) => row.id === intoHouseholdId)!;
    const inOrder = [into, ...households.filter((row) => row !== into)];
    const choices = mergeChoices(inOrder, present);
    const line = chosen.envelopeLine ?? choices.newLine ?? into.envelopeNames[0] ?? null;
    if (chosen.envelopeLine && ![choices.newLine, ...choices.oldLines.map((old) => old.line)].includes(chosen.envelopeLine)) {
      throw new InvalidChangeError('Choose one of the envelope lines shown.');
    }
    if (chosen.addressFrom && !inOrder.some((row) => row.id === chosen.addressFrom && row.mailingAddress?.trim())) {
      throw new InvalidChangeError('Choose one of the addresses shown.');
    }
    const home = inOrder.find((row) => (chosen.addressFrom ? row.id === chosen.addressFrom : row.mailingAddress?.trim())) ?? into;

    // The merged form can't be sent until someone answers for these people.
    const warnings: string[] = [];
    for (const wedding of WEDDINGS) {
      const invited = present.filter((row) => isInvited(row, wedding) && !disabledWeddings(row).includes(wedding));
      const answers = invited.length
        ? await tx
            .select({ guestId: rsvpAnswers.guestId, attending: rsvpAnswers.attending })
            .from(rsvpAnswers)
            .where(and(inArray(rsvpAnswers.guestId, invited.map((row) => row.id)), eq(rsvpAnswers.wedding, wedding)))
        : [];
      const replied = new Set(answers.filter((row) => row.attending !== null).map((row) => row.guestId));
      const silent = invited.filter((row) => !replied.has(row.id));
      if (replied.size > 0 && silent.length > 0) {
        warnings.push(
          `Not everyone has replied for ${WEDDING_NAME[wedding]}: ${names(silent)}. The shared form will ask for their answer.`
        );
      }
    }

    return {
      summary: `Merge ${names(present)} into one household. Everyone keeps their answers, and the next RSVP covers all of them.`,
      warnings,
      rows: [
        ...moving.map((row) => ({
          table: 'guests',
          key: row.id,
          label: fullName(row),
          before: { householdId: row.householdId },
          after: { householdId: intoHouseholdId },
        })),
        ...households
          .filter((row) => row.id !== intoHouseholdId)
          .map((row) => ({
            table: 'households',
            key: row.id,
            label: row.label || 'Household',
            before: { removed: false },
            after: { removed: true },
          })),
        { table: 'households', key: intoHouseholdId, label: 'New envelopes', before: into.envelopeNames[0] ?? '', after: line ?? '', asked: true },
        ...(home !== into ? [{ table: 'households', key: intoHouseholdId, label: MAILING_ADDRESS_ROW, before: fullAddress(into), after: fullAddress(home) }] : []),
      ],
      choices,
      depends: [households, everyone],
      async execute(batch) {
        if (choices.addresses.length > 0 && !chosen.addressFrom) {
          throw new InvalidChangeError('These households have different addresses. Choose which one to keep.');
        }
        await batch.update('households', into, {
          envelopeNames: withFirstLine(line, ...inOrder.map((row) => row.envelopeNames)),
          mailingAddress: home.mailingAddress,
          mailingPlace: home.mailingPlace,
          apartment: home.apartment,
          addressChecked: home.addressChecked,
        });
        for (const row of moving) await batch.update('guests', row, { householdId: intoHouseholdId });
        for (const row of households) {
          if (row.id !== intoHouseholdId) await batch.update('households', row, { removedAt: new Date() });
        }
      },
    };
  },

  'guest.disable': (tx, input, lock) => planInvitations(tx, input.guestIds, input.weddings, false, lock),
  'guest.enable': (tx, input, lock) => planInvitations(tx, input.guestIds, input.weddings, true, lock),
};

const sameText = (one: string, other: string): boolean => normalize(one) === normalize(other);
/** The assistants' server hides this row. */
export const MAILING_ADDRESS_ROW = 'Mailing address';
const fullAddress = (row: HouseholdRow): string =>
  [row.mailingAddress, row.apartment].map((part) => part?.trim()).filter(Boolean).join(', ');

/** `households` starts with the one the others join. */
function mergeChoices(households: HouseholdRow[], present: GuestRow[]): MergeChoices {
  const people = [...present].sort((a, b) => a.firstName.localeCompare(b.firstName));
  const nameOf = (home: HouseholdRow) => home.label || names(people.filter((row) => row.householdId === home.id)) || 'Household';
  const newLine = envelopeLine(people);
  const oldLines = households
    .flatMap((home) => (home.envelopeNames[0]?.trim() ? [{ line: home.envelopeNames[0].trim(), household: nameOf(home) }] : []))
    .filter(({ line }, at, all) => line !== newLine && all.findIndex((other) => other.line === line) === at);
  const addresses = households
    .filter((home) => home.mailingAddress?.trim())
    .map((home) => ({ householdId: home.id, household: nameOf(home), address: fullAddress(home) }))
    .filter(({ address }, at, all) => all.findIndex((other) => sameText(other.address, address)) === at);
  return { kind: 'merge', oldLines, newLine, addresses: addresses.length > 1 ? addresses : [] };
}

async function planInvitations(
  tx: Tx,
  guestIds: string[],
  weddings: Wedding[],
  enable: boolean,
  lock: boolean
): Promise<Plan> {
  if (enable) await refuseOver(tx, weddings);
  const rows = await requireGuests(tx, guestIds, lock);
  const warnings: string[] = [];
  const changes = rows.map((row) => ({
    row,
    weddings: weddings.filter((wedding) => {
      const active = isInvited(row, wedding) && row[disabledColumn(wedding)] === null;
      return enable ? !active : active;
    }),
  }));
  for (const wedding of weddings) {
    const uninvited = rows.filter((row) => !isInvited(row, wedding));
    if (uninvited.length > 0 && !enable) warnings.push(`Not invited to ${WEDDING_NAME[wedding]}, so nothing changes: ${names(uninvited)}.`);
  }
  if (!enable) {
    const lockedOut = rows.filter((row) =>
      WEDDINGS.every((wedding) => !isInvited(row, wedding) || row[disabledColumn(wedding)] !== null || weddings.includes(wedding))
    );
    if (lockedOut.length > 0) warnings.push(`No invitations left, so they can no longer log in: ${names(lockedOut)}.`);
  }
  const places = weddings.map((wedding) => WEDDING_NAME[wedding]).join(' and ');
  return {
    summary: enable
      ? `Invite ${names(rows)} to ${places}. Any earlier answers come back.`
      : `Withdraw the ${places} invitation of ${names(rows)}. Their answers are kept.`,
    warnings,
    rows: changes
      .filter((change) => change.weddings.length > 0)
      .map((change) => ({
        table: 'guests',
        key: change.row.id,
        label: fullName(change.row),
        before: Object.fromEntries(change.weddings.map((wedding) => [WEDDING_NAME[wedding], enable ? 'not invited' : 'invited'])),
        after: Object.fromEntries(change.weddings.map((wedding) => [WEDDING_NAME[wedding], enable ? 'invited' : 'disabled'])),
      })),
    depends: [rows],
    async execute(batch) {
      const now = new Date();
      for (const change of changes) {
        await batch.update(
          'guests',
          change.row,
          Object.assign(
            {},
            ...change.weddings.map((wedding) =>
              enable ? { [invitedColumn(wedding)]: true, [disabledColumn(wedding)]: null } : { [disabledColumn(wedding)]: now }
            )
          )
        );
      }
    },
  };
}

function plan(tx: Tx, input: GuestActionInput, lock: boolean): Promise<Plan> {
  // The key and the input always match; TypeScript can't see that across a union.
  return (PLANS[input.action] as (tx: Tx, input: GuestActionInput, lock: boolean) => Promise<Plan>)(tx, input, lock);
}

/** Without the answers to `choices`, which are given after the preview and checked by the plan itself. */
function fingerprintOf(input: GuestActionInput, { depends }: Plan): string {
  const { stayingLine: _a, leavingLine: _b, envelopeLine: _c, addressFrom: _d, ...asked } = input as Record<string, unknown>;
  return hash([asked, depends]);
}

async function preview(input: GuestActionInput): Promise<ChangePreview> {
  const checked = normalizeInput(input);
  return getDb().transaction(
    async (tx) => {
      const planned = await plan(tx, checked, false);
      return {
        summary: planned.summary,
        rows: planned.rows,
        ...(planned.choices && { choices: planned.choices }),
        warnings: planned.rows.length === 0 ? [...planned.warnings, 'Nothing would change.'] : planned.warnings,
        fingerprint: fingerprintOf(checked, planned),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

async function apply(input: GuestActionInput, actor: Actor, fingerprint?: string): Promise<ChangeResult> {
  const checked = normalizeInput(input);
  const { value: warnings, ...result } = await runBatch(actor, checked.action, async (batch) => {
    const planned = await plan(batch.tx, checked, true);
    if (fingerprint !== undefined && fingerprint !== fingerprintOf(checked, planned)) throw new StaleChangeError();
    if (planned.rows.length === 0) {
      throw new InvalidChangeError(['Nothing would change.', ...planned.warnings].join(' '));
    }
    await planned.execute(batch);
    return planned.warnings;
  });
  return { ...result, warnings };
}

const OLD_ADDRESS = 'This changed an address or envelope line when each guest had their own. Edit it on their household instead.';
const CHANGED_SINCE = 'Something in this change has been edited again since, so it can no longer be undone as a whole.';

/** What undoing the creation of a row means where rows can't be hidden. */
const EMPTIED: Partial<Record<TableName, Row>> = {
  rsvp_answers: { attending: null, stayingFriday: false, stayingSaturday: false },
  rsvp_event_choices: { attending: false },
};

async function undo(batchId: string, actor: Actor): Promise<ChangeResult> {
  if (!isUuid(batchId)) throw new InvalidChangeError('That change does not exist.');
  const { value: warnings, ...result } = await runBatch(
    actor,
    'undo',
    async (batch) => {
      const { tx } = batch;
      const logged = await tx.select().from(auditLog).where(eq(auditLog.batchId, batchId)).orderBy(asc(auditLog.id));
      if (logged.length === 0) throw new InvalidChangeError('That change does not exist.');
      // Who signed in and which passkeys exist is not something to undo.
      if (logged.some((entry) => entry.action.startsWith('access.'))) {
        throw new InvalidChangeError("Sign-in history can't be undone.");
      }
      if (logged.some(isOldAddressEdit)) throw new InvalidChangeError(OLD_ADDRESS);
      // Submissions are history and stay. The answers that point to them move back.
      const entries = logged.flatMap((entry) => {
        if (entry.tableName === 'rsvp_submissions') return [];
        if (!isTableName(entry.tableName)) throw new InvalidChangeError("That change can't be undone here.");
        return [{ ...entry, tableName: entry.tableName }];
      });

      // Same lock order as everything else, so an RSVP can't slip in between.
      const guestIds = new Set<string>();
      const householdIds = new Set<string>();
      for (const { tableName, rowKey, before, after } of entries) {
        if (tableName === 'households') householdIds.add(rowKey);
        if (tableName === 'guests' || tableName === 'rsvp_answers' || tableName === 'rsvp_event_choices') {
          guestIds.add(rowKey.split(':')[0]);
        }
        for (const side of [before, after]) {
          if (tableName === 'guests' && typeof side?.householdId === 'string') householdIds.add(side.householdId);
        }
      }
      if (guestIds.size > 0) {
        const where = inArray(guests.id, [...guestIds]);
        for (const row of await readGuests(tx, where, false)) householdIds.add(row.householdId);
        await readHouseholds(tx, [...householdIds], true);
        await readGuests(tx, where, true);
      } else {
        await readHouseholds(tx, [...householdIds], true);
      }

      const lastId = logged.at(-1)!.id;
      const later = await tx
        .select({ tableName: auditLog.tableName, rowKey: auditLog.rowKey })
        .from(auditLog)
        .where(
          and(
            gt(auditLog.id, lastId),
            ne(auditLog.batchId, batchId),
            inArray(auditLog.rowKey, entries.map((entry) => entry.rowKey))
          )
        );
      const editedSince = new Set(later.map((entry) => `${entry.tableName}|${entry.rowKey}`));

      for (const { tableName, rowKey, before, after } of entries.reverse()) {
        const current = await lockRow(tx, tableName, rowKey);
        const unchanged =
          current !== null &&
          !editedSince.has(`${tableName}|${rowKey}`) &&
          Object.entries(after ?? {}).every(([column, value]) => (tableName === 'guests' && MOVED_COLUMNS.includes(column)) || sameValue(toJson(current[column]), value));
        if (!unchanged) throw new StaleChangeError(CHANGED_SINCE);

        if (before) await batch.update(tableName, current, fromJson(tableName, before));
        else if (TABLES[tableName].removable) await batch.update(tableName, current, { removedAt: new Date() });
        else if (EMPTIED[tableName]) await batch.update(tableName, current, EMPTIED[tableName]);
        else throw new InvalidChangeError("That change can't be undone here.");
      }

      // Others may have joined or left these households since, without editing the rows above.
      if (householdIds.size > 0) {
        const households = await readHouseholds(tx, [...householdIds], false);
        const removed = households.filter((row) => row.removedAt).map((row) => row.id);
        const stranded = removed.length
          ? await readGuests(tx, and(inArray(guests.householdId, removed), notRemoved)!, false)
          : [];
        if (stranded.length > 0) throw new StaleChangeError(CHANGED_SINCE);
      }
      return [];
    },
    batchId
  );
  return { ...result, warnings };
}

export const guestActions: GuestActions = { preview, apply, undo };
