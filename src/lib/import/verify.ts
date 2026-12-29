/**
 * Compares what is now in Postgres with the raw export, field by field and link
 * by link. It deliberately doesn't use `map.ts`, so a mapping mistake shows up
 * here instead of being checked against itself. Links are compared from both
 * ends, because Notion stores both.
 */
import { getTableName, isNull, type InferSelectModel } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Executor } from '../../db/client';
import * as schema from '../../db/schema';
import { normalize } from '../normalize';
import { memberAttendedResponse } from '../rsvp-attendance';
import type { Corrections } from './corrections';
import { canonical, same } from './ids';
import { pageTexts } from './map';
import type { Disagreement } from './rsvps';
import { joinText, type NotionExport, type NotionProp, type NotionRow } from './notion';

export interface Check {
  name: string;
  compared: number;
  /** Rows changed on the new site since, so not compared. */
  skipped: number;
  /** Notion contradicts itself here, or the corrections file overrules it. The report lists each case. */
  explained: number;
  mismatches: string[];
}

type Row = Record<string, unknown>;
const WEDDINGS: Record<string, string> = { NYC: 'nyc', 'New York': 'nyc', France: 'france' };

/** The raw Notion value and the stored one, both reduced to the same plain form. */
function expected(value: NotionProp): unknown {
  switch (value.type) {
    case 'title':
      return joinText(value.title);
    case 'rich_text':
      return joinText(value.rich_text);
    case 'select':
      return value.select?.name ?? '';
    case 'status':
      return value.status?.name ?? '';
    case 'multi_select':
      return value.multi_select.map((option) => option.name);
    case 'checkbox':
      return value.checkbox;
    case 'number':
      return value.number ?? '';
    case 'date':
      return value.date?.start ?? '';
    case 'email':
      return value.email ?? '';
    case 'url':
      return value.url ?? '';
    case 'place':
      return value.place ?? '';
    case 'relation':
      return value.relation.map((item) => item.id).join() || '';
    default:
      throw new Error(`Can't compare a ${value.type} column.`);
  }
}

type Field = string | ((row: Row) => unknown);
interface TableSpec {
  databases: string[];
  table: PgTable;
  /** Notion column → stored column, or how to rebuild the Notion value from the row. */
  fields: Record<string, Field>;
  /** Columns copied into the notes. */
  notes?: string[];
}

const joined = (column: string) => (row: Row) => (row[column] as string[]).join('\n');
const wedding = (column: string): Field => (row) => row[column] ?? '';

const SPECS: TableSpec[] = [
  {
    databases: ['Guest List'],
    table: schema.guests,
    fields: {
      'Name of Guest': 'invitationTitle', 'First Name': 'firstName', 'Last Name': 'lastName', 'Also Known As': joined('aka'),
      'Envelope Names': joined('envelopeNames'), Group: 'groups', 'Guest Email': 'email', Country: 'country',
      'Mailing Address': 'mailingPlace', 'Apartment Nº': 'apartment', Car: 'car', 'Dietary Needs': 'dietary', '+1': 'isPlusOne',
      'Is Child': 'isChild', 'Is Baby': 'isBaby', 'NYC Invite Sent': 'mailStatusNyc', 'France Save the Date Sent': 'mailStatusFrance',
      'NYC Thank You Sent': 'thankYouSentNyc', 'France Thank You Sent': 'thankYouSentFrance', RSVP: 'notionRsvpStatus',
    },
  },
  {
    databases: ['Event Catalog'],
    table: schema.events,
    fields: {
      'Event Name': 'name', 'Event Name FR': 'nameFr', 'Event Type': 'type', Wedding: wedding('wedding'), Day: 'dayId',
      'Event Date': 'date', Time: 'time', 'Time FR': 'timeFr', 'Start Time': 'startTime', Duration: 'duration', Location: 'location',
      'Location FR': 'locationFr', Description: 'description', 'Description FR': 'descriptionFr', 'Show on Website': 'showOnWebsite',
    },
  },
  {
    databases: ['Wedding Timeline'],
    table: schema.days,
    fields: { Event: 'name', Location: wedding('wedding'), Date: 'date', Status: 'status' },
    notes: ['Notes'],
  },
  {
    databases: ['Wedding Expenses FRANCE', 'Wedding Expenses NEW YORK'],
    table: schema.expenses,
    fields: {
      Name: 'name', Category: 'categoryId', Vendor: 'vendorId', 'Wedding Timeline': 'dayId', Status: 'status', 'Unit Price': 'unitPrice',
      'Contract Qty': 'contractQty', 'Per Guest Price': 'perGuestPrice', 'Adult Only': 'adultOnly', 'Child Only': 'childOnly',
      Exclude: 'excluded', 'Pricing Rule': 'pricingRule', 'Paid Directly': 'paidDirectly', 'Due Date': 'dueDate',
      'Food Selection': 'foodSelections',
    },
    notes: ['Notes'],
  },
  { databases: ['Wedding Budget'], table: schema.budgetCategories, fields: { Name: 'name', 'France Budget (€)': 'franceBudget' } },
  { databases: ['Vendors FRANCE'], table: schema.vendors, fields: { Name: 'name', Contact: 'contact' }, notes: ['Notes'] },
  {
    databases: ['Payments FRANCE'],
    table: schema.payments,
    fields: { Payment: 'title', Vendor: 'vendorId', Amount: 'amount', Date: 'paidOn', Method: 'method' },
    notes: ['Notes'],
  },
  {
    databases: ['Wedding Estimate - Margaux & Sam'],
    table: schema.estimateArchive,
    fields: {
      Name: 'name', Day: 'day', Type: 'type', Status: 'status', 'Total TTC (€)': 'totalTtc',
      ...Object.fromEntries(
        ['Total HT (€)', 'Quantity', 'Unit Price (€)', 'Unit Price TTC', 'Tips', 'Food selections'].map((column) => [
          column, (row: Row) => (row.properties as Row)[column] ?? '',
        ])
      ),
      'Final Number Due Date': (row) => ((row.properties as Row)['Final Number Due Date'] as Row | null)?.start ?? '',
    },
    notes: ['Notes'],
  },
  {
    databases: ['Schedule & Tasks'],
    table: schema.tasks,
    fields: { Name: 'name', Who: 'who', Done: 'status', Date: 'date', Select: wedding('wedding') },
  },
  {
    databases: ['Wedding Day Itinerary'],
    table: schema.itineraryItems,
    fields: { Event: 'name', 'Start Time': 'startTime', Duration: 'duration', Location: 'locations', "Who's Involved?": 'people' },
  },
  {
    databases: ['Registry Gifts & Thank-You Notes'],
    table: schema.gifts,
    fields: {
      'Gift / Item': 'name', 'Record Type': 'recordType', 'Gift Source': 'source', 'Received Date': 'receivedDate', Amount: 'amount',
      'Delivery / Cash Status': 'deliveryStatus', 'Registry Item Link': 'itemUrl', 'Guest Note': 'guestNote',
      'Thank-You Status': 'thankYouStatus', 'Thank-You Language': 'thankYouLanguage', 'Acknowledgement Text': 'acknowledgement',
    },
    notes: ['Notes'],
  },
  { databases: ['Seating Chart'], table: schema.seatingTables, fields: { Name: 'name' } },
];

const WEDDING_COLUMNS = new Set(['Wedding', 'Select']);

/** The cases where Notion contradicts itself. Each must be named; anything else is a mismatch. */
export interface Known {
  disagreements: Disagreement[];
  corrections: Corrections | null;
  /** Response pages that are copies: page → the submission they repeat. */
  echoes: ReadonlyMap<string, string>;
}

export async function verifyImport(db: Executor, data: NotionExport, kept: ReadonlySet<string>, known: Known): Promise<Check[]> {
  const checks: Check[] = [];
  const corrections = known.corrections;
  const newExpenses = corrections?.expenses;
  const isRemoved = (id: string) => Boolean(newExpenses?.remove.has(id) || corrections?.guests.get(id)?.remove || corrections?.days.has(id));
  /** The day itself, or the one it was merged into. */
  const dayNow = (id: unknown) => corrections?.days.get(String(id))?.mergeInto ?? id;
  const check = (name: string): Check => {
    const added = { name, compared: 0, skipped: 0, explained: 0, mismatches: [] as string[] };
    checks.push(added);
    return added;
  };
  const compare = (to: Check, what: string, wanted: unknown, found: unknown) => {
    to.compared++;
    if (!same(wanted, found)) {
      to.mismatches.push(`${what}: Notion ${canonical(wanted)?.slice(0, 120)}, Postgres ${canonical(found)?.slice(0, 120)}`);
    }
  };
  const isKept = (table: PgTable, key: string) => kept.has(`${getTableName(table)}:${key}`);
  const rowsIn = (name: string): NotionRow[] => data.databases[name]?.rows ?? [];
  const ids = (row: NotionRow, column: string): string[] => {
    const key = Object.keys(row.properties).find((name) => name.trim() === column);
    const value = key ? row.properties[key] : undefined;
    if (value?.type !== 'relation') throw new Error(`"${column}" on ${row.id} is not a link.`);
    return value.relation.map((item) => item.id);
  };
  const raw = (row: NotionRow, column: string) => expected(row.properties[column]);

  // ── Every row, every field, every note ────────────────────────────────────
  const stored = new Map<string, Map<string, Row>>();
  const read = async (table: PgTable) => {
    const rows = ((await db.select().from(table)) as Row[]).filter((row) => !row.removedAt);
    stored.set(getTableName(table), new Map(rows.map((row) => [String(row.id), row])));
    return stored.get(getTableName(table))!;
  };
  const checkText = (to: Check, row: NotionRow, text: string, columns: string[] = []) => {
    const wanted = [
      ...pageTexts(data, row.id),
      ...columns.flatMap((column) => {
        const value = row.properties[column];
        return value.type === 'rich_text' ? value.rich_text.map((part) => part.plain_text.trim()).filter(Boolean) : [];
      }),
    ];
    // Lists and quotes add marks at the start of lines, so compare the words only.
    const words = (value: string) => value.replace(/^[>\s]+/gm, '').replace(/\\\|/g, '|').replace(/<br>/g, '').replace(/\s+/g, '');
    const all = words(text);
    let from = 0;
    for (const part of wanted) {
      to.compared++;
      const at = all.indexOf(words(part), from);
      if (at === -1) to.mismatches.push(`${row.id}: text missing or out of order: "${part.slice(0, 80)}"`);
      else from = at + words(part).length;
    }
  };

  for (const { databases, table, fields, notes } of SPECS) {
    const name = getTableName(table);
    const rows = await read(table);
    const wanted = databases.flatMap((title) => rowsIn(title));
    const count = check(`${name}: rows`);
    const missing = wanted.filter((row) => !rows.has(row.id) && !isKept(table, row.id) && !isRemoved(row.id));
    count.explained = wanted.filter((row) => isRemoved(row.id)).length;
    count.compared = wanted.length - count.explained;
    count.mismatches.push(...missing.map((row) => `${row.id} is not in Postgres`));

    const byField = check(`${name}: fields`);
    const text = check(`${name}: notes`);
    for (const row of wanted) {
      const found = rows.get(row.id);
      if (!found) continue;
      if (isKept(table, row.id)) {
        byField.skipped++;
        continue;
      }
      for (const [column, field] of Object.entries(fields)) {
        const value = row.properties[column];
        // New York expenses have fewer columns than France ones.
        if (!value) continue;
        if (typeof field === 'string' && field in (newExpenses?.change.get(row.id)?.fields ?? corrections?.guests.get(row.id)?.flags ?? {})) {
          byField.explained++;
          continue;
        }
        let want = expected(value);
        const isWedding = WEDDING_COLUMNS.has(column) || (column === 'Location' && table === schema.days);
        if (isWedding && want !== '') want = WEDDINGS[String(want)];
        if (field === 'dayId') want = dayNow(want);
        compare(byField, `${row.id} ${column}`, want, typeof field === 'string' ? (found[field] ?? '') : field(found));
      }
      checkText(text, row, String(found.notes), notes);
    }
  }

  // ── Guests ────────────────────────────────────────────────────────────────
  const guests = rowsIn('Guest List');
  const storedGuests = stored.get('guests')! as Map<string, InferSelectModel<typeof schema.guests>>;
  const invitations = check('guests: invitations and gift weddings');
  const homes = check('households: Related Guests');
  // Walks the links itself, one guest at a time.
  const related = new Map(guests.map((row) => [row.id, ids(row, 'Related Guests')]));
  for (const row of guests) for (const other of related.get(row.id)!) if (!related.get(other)?.includes(row.id)) related.get(other)?.push(row.id);
  const reachedFrom = (id: string) => {
    const reached = new Set([id]);
    for (const member of reached) for (const other of related.get(member) ?? []) reached.add(other);
    return [...reached].sort();
  };
  /** Where the corrections file puts each guest, named after the first member of that Notion group. */
  const decidedHome = new Map(guests.map((row) => [row.id, reachedFrom(corrections?.guests.get(row.id)?.household ?? row.id)[0]]));
  const decidedHouseholds: [string, string[], string[]][] = [];
  for (const row of guests) {
    const found = storedGuests.get(row.id);
    if (!found) continue;
    if (isKept(schema.guests, row.id)) {
      invitations.skipped++;
      homes.skipped++;
      continue;
    }
    const names = raw(row, 'Event Invitations') as string[];
    const decided = corrections?.guests.get(row.id)?.invited ?? {};
    for (const [which, label, value] of [['nyc', 'NYC', found.invitedNyc], ['france', 'France', found.invitedFrance]] as const) {
      if (decided[which] === undefined) compare(invitations, `${row.id} ${label}`, names.includes(label), value);
      else invitations.explained++;
    }
    compare(invitations, `${row.id} Gift For`, (raw(row, 'Gift For') as string[]).map((name) => WEDDINGS[name]), found.giftFor);
    const reached = reachedFrom(row.id);
    const wanted = guests.map((guest) => guest.id).filter((id) => decidedHome.get(id) === decidedHome.get(row.id) && !isRemoved(id)).sort();
    const together = [...storedGuests.values()].filter((guest) => guest.householdId === found.householdId).map((guest) => guest.id);
    if ([...reached, ...together].some((id) => isKept(schema.guests, id))) homes.skipped++;
    else if (same(reached, wanted)) compare(homes, row.id, reached, together.sort());
    else {
      homes.explained++;
      decidedHouseholds.push([row.id, wanted, together.sort()]);
    }
  }
  const livingHomes = new Set((await db.select().from(schema.households).where(isNull(schema.households.removedAt))).map((row) => row.id));
  for (const guest of storedGuests.values()) {
    homes.compared++;
    if (!livingHomes.has(guest.householdId)) homes.mismatches.push(`${guest.id} is in a hidden household`);
  }

  // ── Links, from both ends ─────────────────────────────────────────────────
  const link = (name: string, table: PgTable, pairs: [string, string][], ends: [string, string, boolean][]) => {
    const found = new Set(pairs.map((pair) => pair.join(':')));
    for (const [title, column, flipped] of ends) {
      const to = check(`${name}: ${title} › ${column}`);
      const wanted = new Set(
        rowsIn(title).flatMap((row) => ids(row, column).map((id) => (flipped ? `${id}:${row.id}` : `${row.id}:${id}`)))
      );
      for (const key of new Set([...wanted, ...found])) {
        if (isKept(table, key)) to.skipped++;
        else compare(to, key, wanted.has(key), found.has(key));
      }
    }
  };
  const linked = async <T extends PgTable>(table: T, a: string, b: string) =>
    ((await db.select().from(table as PgTable)) as Row[])
      .filter((row) => !row.removedAt)
      .map((row): [string, string] => [String(row[a]), String(row[b])]);
  link('gift_guests', schema.giftGuests, await linked(schema.giftGuests, 'giftId', 'guestId'), [
    ['Registry Gifts & Thank-You Notes', 'Guest List Link', false], ['Guest List', 'Gifts', true],
  ]);
  link('seats', schema.seats, await linked(schema.seats, 'tableId', 'guestId'), [
    ['Seating Chart', 'Guest List', false], ['Guest List', 'Seating Chart', true],
  ]);
  /** A stored link column against the other end's list. Skips rows edited since. */
  const mirror = (table: PgTable, column: string, title: string, back: string, only?: (row: Row) => boolean) => {
    const to = check(`${getTableName(table)}.${column}: ${title} › ${back}`);
    const rows = [...stored.get(getTableName(table))!.values()].filter((row) => !only || only(row));
    for (const owner of rowsIn(title)) {
      // A merged day has nothing left, and the day that took it in has both.
      const merged = column === 'dayId' ? rowsIn(title).filter((row) => row.id !== owner.id && dayNow(row.id) === owner.id) : [];
      const wanted = column === 'dayId' && dayNow(owner.id) !== owner.id ? [] : [owner, ...merged].flatMap((row) => ids(row, back));
      const found = rows.filter((row) => row[column] === owner.id).map((row) => String(row.id));
      const live = (id: string) => !isKept(table, id);
      if (![...wanted, ...found].every(live)) to.skipped++;
      compare(to, owner.id, wanted.filter(live).sort(), found.filter(live).sort());
    }
  };
  // Notion only links France expenses back from these three.
  const france = (row: Row) => row.wedding === 'france';
  mirror(schema.events, 'dayId', 'Wedding Timeline', 'Events');
  mirror(schema.expenses, 'dayId', 'Wedding Timeline', 'Expenses', france);
  mirror(schema.expenses, 'categoryId', 'Wedding Budget', 'Wedding Expenses', france);
  mirror(schema.expenses, 'vendorId', 'Vendors FRANCE', 'Expenses');
  mirror(schema.payments, 'vendorId', 'Vendors FRANCE', 'Payments');

  // ── RSVPs ─────────────────────────────────────────────────────────────────
  const submissions = await db.select().from(schema.rsvpSubmissions).orderBy(schema.rsvpSubmissions.submittedAt);
  const latest = new Map(submissions.filter((row) => row.notionPageId).map((row) => [row.notionPageId!, row]));
  const replies = check('rsvp_submissions: Notion responses, stored whole');
  const parsed = rowsIn('RSVP Responses').map((row) => {
    const details = JSON.parse(String(raw(row, 'Details')) || '{}') as {
      eventsAttending?: string[]; attendance?: { guestId: string; attending: boolean }[];
    };
    return {
      row, details, guestIds: ids(row, 'Guest'), wedding: WEDDINGS[String(raw(row, 'Event'))],
      at: new Date(String(raw(row, 'Submitted At'))), status: raw(row, 'Status') as 'Attending' | 'Declined' | 'Partial',
      names: String(raw(row, 'Guests Attending')),
    };
  });
  for (const { row, wedding: which, status, names } of parsed) {
    if (known.echoes.has(row.id)) {
      replies.explained++;
      continue;
    }
    const found = latest.get(row.id);
    const values = (from: NotionRow | undefined) =>
      from && Object.fromEntries(Object.entries(from.properties).map(([column, value]) => [column, expected(value)]));
    compare(replies, `${row.id} payload`, values(row), values(found?.payload as NotionRow | undefined));
    compare(
      replies, row.id,
      [which, status, names, raw(row, 'Dietary Needs'), raw(row, 'Message')],
      [found?.wedding, found?.status, found?.guestsAttending, found?.dietary ?? '', found?.message ?? '']
    );
  }
  const linkedResponses = check('rsvp_submissions: Guest List › RSVP Responses');
  for (const guest of guests) {
    const mine = submissions.filter(
      (row) => row === latest.get(row.notionPageId ?? '') && ids(row.payload as NotionRow, 'Guest').includes(guest.id)
    );
    const current = new Set(parsed.map(({ row }) => row.id));
    compare(
      linkedResponses, guest.id, ids(guest, 'RSVP Responses').filter((id) => !known.echoes.has(id)).sort(),
      mine.map((row) => row.notionPageId!).filter((id) => current.has(id) && !known.echoes.has(id)).sort()
    );
  }

  const answers = check('rsvp_answers: one per guest who replied');
  const choices = check('rsvp_event_choices: events chosen');
  const events = new Map(rowsIn('Event Catalog').map((row) => [row.id, WEDDINGS[String(raw(row, 'Wedding'))]]));
  const storedAnswers = new Map((await db.select().from(schema.rsvpAnswers)).map((row) => [`${row.guestId}:${row.wedding}`, row]));
  const storedChoices = await db.select().from(schema.rsvpEventChoices);
  const LINKS = 'Events Attending links';
  const pageOf = new Map(
    submissions.map((row) => [row.id, row.notionPageId ?? ((row.payload as { source?: string }).source ? LINKS : null)])
  );
  const decidedAnswers = new Set<string>();
  const nights = check('rsvp_answers: Staying Fri and Sat Night');
  const attended = check('rsvp_event_choices: Guest List › Events Attending');
  const attendedBack = check('Notion: Event Catalog › Guests Attending has the same links');
  const catalogLinks = new Set(rowsIn('Event Catalog').flatMap((row) => ids(row, 'Guests Attending').map((id) => `${id}:${row.id}`)));
  const guestLinks = new Set(guests.flatMap((row) => ids(row, 'Events Attending').map((id) => `${row.id}:${id}`)));
  for (const key of new Set([...catalogLinks, ...guestLinks])) compare(attendedBack, key, guestLinks.has(key), catalogLinks.has(key));
  const differs = new Set(known.disagreements.flatMap((item) => (item.eventIds ?? []).map((id) => `${item.guestId}:${id}`)));
  const nightsDiffer = new Set(known.disagreements.filter((item) => item.kind === 'nights').map((item) => item.guestId));
  for (const guest of guests) {
    for (const which of ['nyc', 'france'] as const) {
      const key = `${guest.id}:${which}`;
      if (isKept(schema.rsvpAnswers, key)) {
        answers.skipped++;
        continue;
      }
      const reply = parsed
        .filter((item) => item.wedding === which)
        .filter((item) => item.guestIds.includes(guest.id) || item.details.attendance?.some((entry) => entry.guestId === guest.id))
        .sort((a, b) => b.at.getTime() - a.at.getTime() || a.row.id.localeCompare(b.row.id))[0];
      const found = storedAnswers.get(key);
      const decided = corrections?.guests.get(guest.id);
      if (decided?.remove || (decided?.answers[which] && !(reply && reply.at > corrections!.cutoff))) {
        // Compared with the corrections file below instead.
        for (const to of [answers, choices, ...(which === 'france' ? [nights] : [])]) to.explained++;
        attended.explained += ids(guest, 'Events Attending').filter((id) => events.get(id) === which).length;
        decidedAnswers.add(key);
        continue;
      }
      const attending =
        reply &&
        memberAttendedResponse(
          {
            status: reply.status, guestIds: reply.guestIds, guestsAttending: reply.names,
            attendanceById: Object.fromEntries((reply.details.attendance ?? []).map((entry) => [entry.guestId, entry.attending])),
          },
          { id: guest.id, normalizedName: normalize(`${raw(guest, 'First Name')} ${raw(guest, 'Last Name')}`) }
        );
      // No reply from anyone at home, but linked to events by hand.
      const links = ids(guest, 'Events Attending').filter((id) => events.get(id) === which);
      const home = [guest.id, ...(related.get(guest.id) ?? [])];
      const copyOf = reply && known.echoes.get(reply.row.id);
      const byHand = !reply && links.length > 0 && !parsed.some((item) => item.wedding === which && item.guestIds.some((id) => home.includes(id)));
      compare(
        answers, key,
        copyOf ? [attending, copyOf] : reply ? [attending, reply.row.id, reply.at.toISOString()] : byHand ? [true, LINKS] : null,
        found && copyOf ? [found.attending, found.submissionId]
          : found ? [found.attending, pageOf.get(found.submissionId), ...(byHand ? [] : [found.answeredAt.toISOString()])] : null
      );
      if (which === 'france') {
        const ticked = [raw(guest, 'Staying Fri Night'), raw(guest, 'Staying Sat Night')];
        const stored = [found?.stayingFriday ?? false, found?.stayingSaturday ?? false];
        if (!same(ticked, stored) && nightsDiffer.has(guest.id)) nights.explained++;
        else compare(nights, guest.id, ticked, stored);
      }
      const wantedEvents = byHand ? links : attending ? (reply.details.eventsAttending ?? []).filter((id) => events.get(id) === which) : [];
      const foundEvents = storedChoices.filter((row) => row.guestId === guest.id && row.attending && events.get(row.eventId) === which);
      compare(choices, key, [...new Set(wantedEvents)].sort(), foundEvents.map((row) => row.eventId).sort());
      for (const id of links) {
        const chosen = foundEvents.some((row) => row.eventId === id);
        if (!chosen && differs.has(`${guest.id}:${id}`)) attended.explained++;
        else compare(attended, `${guest.id}:${id}`, true, chosen);
      }
    }
  }

  // ── The corrections file ──────────────────────────────────────────────────
  if (corrections) {
    const guestChecks = check('Corrections file: guests and households');
    const answerChecks = check('Corrections file: answers');
    const expenseChecks = check('Corrections file: New York expenses');
    for (const [id, wanted, found] of decidedHouseholds) compare(guestChecks, `${id} household`, wanted, found);
    const submissionOf = new Map(submissions.map((row) => [row.id, row]));
    for (const [guestId, wanted] of corrections.guests) {
      const guest = storedGuests.get(guestId);
      if (isKept(schema.guests, guestId)) guestChecks.skipped++;
      else {
        compare(guestChecks, `${guestId} removed`, Boolean(wanted.remove), !guest);
        for (const [flag, value] of Object.entries(wanted.flags)) compare(guestChecks, `${guestId} ${flag}`, value, guest?.[flag as 'isBaby']);
      }
      if (wanted.remove) {
        const active = [...storedAnswers.values()].some((row) => row.guestId === guestId && row.attending !== null && !isKept(schema.rsvpAnswers, `${guestId}:${row.wedding}`))
          || storedChoices.some((row) => row.guestId === guestId && row.attending && !isKept(schema.rsvpEventChoices, `${guestId}:${row.eventId}`));
        compare(answerChecks, `${guestId} has no answers`, false, active);
        continue;
      }
      for (const which of ['nyc', 'france'] as const) {
        const key = `${guestId}:${which}`;
        if (wanted.invited[which] !== undefined) {
          if (isKept(schema.guests, guestId)) guestChecks.skipped++;
          else compare(guestChecks, `${key} invited`, wanted.invited[which], which === 'nyc' ? guest?.invitedNyc : guest?.invitedFrance);
        }
        const answer = wanted.answers[which];
        if (!answer) continue;
        const found = storedAnswers.get(key);
        // Someone answered again on the new site.
        if (isKept(schema.rsvpAnswers, key) && answer.attending !== null) answerChecks.skipped++;
        else if (!decidedAnswers.has(key) && !isKept(schema.rsvpAnswers, key)) answerChecks.explained++;
        else if (answer.attending === null) {
          if (found && submissionOf.get(found.submissionId)?.channel !== 'import') answerChecks.skipped++;
          else compare(answerChecks, key, null, found?.attending ?? null);
        } else {
          const from = found && submissionOf.get(found.submissionId);
          const chosen = storedChoices.filter((row) => row.guestId === guestId && row.attending && events.get(row.eventId) === which);
          compare(
            answerChecks, key,
            [answer.attending, answer.stayingFriday, answer.stayingSaturday, answer.receivedVia, answer.note, [...answer.eventIds].sort()],
            [found?.attending, found?.stayingFriday, found?.stayingSaturday, from?.receivedVia, from?.notes, chosen.map((row) => row.eventId).sort()]
          );
        }
      }
    }
    const dayChecks = corrections.days.size ? check('Corrections file: merged days') : null;
    for (const id of dayChecks ? corrections.days.keys() : []) {
      compare(dayChecks!, `${id} hidden`, false, stored.get('days')!.has(id));
      const left = ['events', 'expenses'].flatMap((name) => [...stored.get(name)!.values()].filter((row) => row.dayId === id));
      compare(dayChecks!, `${id} left behind`, [], left.map((row) => row.id));
    }
    const expenses = stored.get('expenses')!;
    for (const [id, { fields, note }] of [...corrections.expenses.change, ...corrections.expenses.add]) {
      if (isKept(schema.expenses, id)) {
        expenseChecks.skipped++;
        continue;
      }
      const found = expenses.get(id);
      for (const [column, value] of Object.entries(fields)) compare(expenseChecks, `${id} ${column}`, column === 'dayId' ? dayNow(value) : value, found?.[column]);
      if (note) compare(expenseChecks, `${id} note`, true, String(found?.notes).endsWith(note));
    }
    for (const id of corrections.expenses.remove.keys()) {
      if (isKept(schema.expenses, id)) expenseChecks.skipped++;
      else compare(expenseChecks, `${id} removed`, false, expenses.has(id));
    }
  }

  // ── Planning pages ────────────────────────────────────────────────────────
  const pages = await read(schema.planningPages);
  const planning = check('planning_pages: rows, titles and parents');
  const planningText = check('planning_pages: text');
  const planningNames = new Set(['Wedding Plan Overview', 'Venue Comparisons']);
  const inDatabase = new Map(
    Object.entries(data.databases).flatMap(([name, { rows }]) => rows.map((row) => [row.id, name] as const))
  );
  for (const { page, blocks } of Object.values(data.pages)) {
    const from = inDatabase.get(page.id);
    if (from && !planningNames.has(from)) continue;
    if (isKept(schema.planningPages, page.id)) {
      planning.skipped++;
      continue;
    }
    const found = pages.get(page.id);
    const title = Object.values(page.properties).find((value) => value.type === 'title');
    compare(planning, page.id, title && expected(title), found?.title);
    checkText(planningText, page, String(found?.body ?? ''));
    // Every page or planning table placed on this page must hang below it.
    const placed: string[] = [];
    const walk = (list: typeof blocks) => {
      for (const block of list) {
        if (block.type === 'child_page') placed.push(block.id);
        if (block.type === 'child_database') {
          const table = Object.entries(data.databases).find(([, { schema: own }]) => own.id === block.id);
          if (table && planningNames.has(table[0])) placed.push(...table[1].rows.map((row) => row.id));
        }
        walk(block.children ?? []);
      }
    };
    walk(blocks);
    for (const id of placed) {
      if (!isKept(schema.planningPages, id)) compare(planning, `${id} parent`, page.id, pages.get(id)?.parentId);
    }
  }
  return checks;
}
