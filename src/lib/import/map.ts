/** Every Notion row, as rows for Postgres. Pure: reads nothing and writes nothing. */
import {
  MAIL_STATUSES,
  PRICING_RULES,
  type FILE_LINK_OWNERS,
  type budgetAssumptions,
  type budgetCategories,
  type days,
  type estimateArchive,
  type events,
  type expenses,
  type fileLinks,
  type giftGuests,
  type gifts,
  type guests,
  type households,
  type itineraryItems,
  type payments,
  type planningPages,
  type priceTiers,
  type rsvpSubmissions,
  type seatingTables,
  type seats,
  type tasks,
  type vendors,
} from '../../db/schema';
import { normalize } from '../normalize';
import type { Wedding } from '../store/contract';
import { isTestGuest, isTestGuestFromNotionProps } from '../test-guests';
import { DROPPED, unmappedColumns } from './columns';
import { readCorrections, type Corrections } from './corrections';
import type { MatchedFile } from './files';
import { readBudgetConstants } from './formulas';
import { stableId } from './ids';
import { blocksToMarkdown, blockValue, indexBlocks, richText } from './markdown';
import {
  checked, database, day, lines, multi, number, parts, plainValue, prop, relation, rowsOf, select, single, status,
  text, textOrNull, titleOf, type NotionBlock, type NotionExport, type NotionRow,
} from './notion';
import { mapAnswers, readResponse, responseSubmitter, type Disagreement, type MappedAnswer } from './rsvps';

type Owner = (typeof FILE_LINK_OWNERS)[number];
export type MappedSubmission = Omit<typeof rsvpSubmissions.$inferInsert, 'id' | 'householdId' | 'notionPageId'> & {
  /** The Notion page, or the key of a `LinkReply`. */
  replyKey: string;
  notionPageId: string | null;
  /** Their household at the time of writing is the submission's household. */
  submitterId: string;
  /** Set when the corrections file moved everyone who sent it out of that household. */
  sentFrom?: string;
  lastEdited: Date;
};

export interface Mapped {
  households: (typeof households.$inferInsert)[];
  guests: (typeof guests.$inferInsert)[];
  days: (typeof days.$inferInsert)[];
  events: (typeof events.$inferInsert)[];
  submissions: MappedSubmission[];
  answers: MappedAnswer[];
  budgetCategories: (typeof budgetCategories.$inferInsert)[];
  vendors: (typeof vendors.$inferInsert)[];
  expenses: (typeof expenses.$inferInsert)[];
  payments: (typeof payments.$inferInsert)[];
  priceTiers: (typeof priceTiers.$inferInsert)[];
  budgetAssumptions: (typeof budgetAssumptions.$inferInsert)[];
  estimateArchive: (typeof estimateArchive.$inferInsert)[];
  tasks: (typeof tasks.$inferInsert)[];
  itineraryItems: (typeof itineraryItems.$inferInsert)[];
  /** Parents come before their sub-pages. */
  planningPages: (typeof planningPages.$inferInsert)[];
  fileLinks: (typeof fileLinks.$inferInsert)[];
  gifts: (typeof gifts.$inferInsert)[];
  giftGuests: (typeof giftGuests.$inferInsert)[];
  seatingTables: (typeof seatingTables.$inferInsert)[];
  seats: (typeof seats.$inferInsert)[];
}
export interface MapResult {
  rows: Mapped;
  disagreements: Disagreement[];
  /** Oddities in the guest list, imported exactly as stored. */
  decisions: { heading: string; items: string[] }[];
  /** What the corrections file asked for, and each change it made, in words. */
  corrections: Corrections | null;
  corrected: string[];
  unmatchedFiles: MatchedFile[];
  /** Worth knowing, but nothing was lost. */
  remarks: string[];
}

/** Connected groups over `Related Guests`, as union-find login does. */
export function groupHouseholds(rows: NotionRow[]): NotionRow[][] {
  const parent = new Map(rows.map((row) => [row.id, row.id]));
  const root = (id: string): string => {
    const up = parent.get(id);
    if (up === undefined) throw new Error(`Related Guests points at ${id}, which is not in the export.`);
    return up === id ? id : root(up);
  };
  for (const row of rows) for (const other of relation(row, 'Related Guests')) parent.set(root(other), root(row.id));
  const groups = new Map<string, NotionRow[]>();
  for (const row of rows) groups.set(root(row.id), [...(groups.get(root(row.id)) ?? []), row]);
  return [...groups.values()].map((group) => [...group].sort(byAge));
}
const byAge = (a: NotionRow, b: NotionRow) => a.created_time.localeCompare(b.created_time) || a.id.localeCompare(b.id);
/** Named after its oldest guest row, so adding someone later keeps the same ID. */
export const householdId = (group: NotionRow[]) => stableId('household', [...group].sort(byAge)[0].id);

const created = (row: NotionRow) => ({ createdAt: new Date(row.created_time) });
const isMailStatus = (value: string | null): value is (typeof MAIL_STATUSES)[number] =>
  MAIL_STATUSES.includes(value as (typeof MAIL_STATUSES)[number]);
const isPricingRule = (value: string): value is (typeof PRICING_RULES)[number] =>
  PRICING_RULES.includes(value as (typeof PRICING_RULES)[number]);

function weddingOf(label: string | null, where: string): Wedding | null {
  if (label === null) return null;
  if (label === 'NYC' || label === 'New York') return 'nyc';
  if (label === 'France') return 'france';
  throw new Error(`Unknown wedding "${label}" on ${where}.`);
}
function needWedding(label: string | null, where: string): Wedding {
  const wedding = weddingOf(label, where);
  if (!wedding) throw new Error(`${where} has no wedding.`);
  return wedding;
}

/** `corrections` is the parsed file described in `corrections.ts`. */
export function mapExport(data: NotionExport, files: MatchedFile[], correctionsFile?: unknown): MapResult {
  const unmapped = unmappedColumns(data);
  if (unmapped.length) throw new Error(`The export doesn't match what the importer knows:\n  ${unmapped.join('\n  ')}`);

  const remarks: string[] = data.problems.map(
    (problem) => `The export could not read ${problem.kind} "${problem.title ?? problem.id}": ${problem.message}`
  );
  const blocks = indexBlocks(data);
  const where = (row: NotionRow) => `"${titleOf(row) || 'untitled'}" (${row.id})`;

  const pageText = (row: NotionRow) => {
    const result = blocksToMarkdown(data.pages[row.id]?.blocks ?? [], blocks);
    const lost = result.skipped.filter((item) => !item.startsWith('button '));
    if (lost.length) remarks.push(`Page ${where(row)}: ${lost.join('; ')}.`);
    return result.text;
  };
  /** Page text first, then any Notion columns that have no column of their own, each under its label. */
  const notesFor = (row: NotionRow, labelled: Record<string, string> = {}) =>
    [
      pageText(row),
      ...Object.entries(labelled)
        .filter(([, value]) => value.trim())
        .map(([label, value]) => `## ${label} (from Notion)\n\n${value}`),
    ]
      .filter(Boolean)
      .join('\n\n');
  const withNotes = (row: NotionRow) => notesFor(row, { Notes: richText(parts(row, 'Notes')) });

  // ── Guests ────────────────────────────────────────────────────────────────
  const guestRows = rowsOf(data, 'Guest List');
  const groups = groupHouseholds(guestRows);
  const householdOf = new Map(groups.flatMap((group) => group.map((row) => [row.id, householdId(group)] as const)));

  const guestList = guestRows.map((row): Mapped['guests'][number] => {
    const invited = multi(row, 'Event Invitations').map((name) => needWedding(name, where(row)));
    const mail = (column: string) => {
      const value = status(row, column);
      if (!isMailStatus(value)) throw new Error(`Unknown "${column}" value "${value}" on ${where(row)}.`);
      return value;
    };
    const place = prop(row, 'Mailing Address', 'place').place;
    const fullName = `${text(row, 'First Name')} ${text(row, 'Last Name')}`;
    return {
      id: row.id,
      householdId: householdOf.get(row.id)!,
      firstName: text(row, 'First Name'),
      lastName: text(row, 'Last Name'),
      invitationTitle: text(row, 'Name of Guest'),
      aka: lines(row, 'Also Known As'),
      envelopeNames: lines(row, 'Envelope Names'),
      groups: multi(row, 'Group'),
      email: prop(row, 'Guest Email', 'email').email,
      country: select(row, 'Country'),
      mailingAddress: place ? (place.address ?? place.name ?? null) : null,
      mailingPlace: place,
      apartment: textOrNull(row, 'Apartment Nº'),
      car: textOrNull(row, 'Car'),
      dietary: textOrNull(row, 'Dietary Needs'),
      isPlusOne: checked(row, '+1'),
      isChild: checked(row, 'Is Child'),
      isBaby: checked(row, 'Is Baby'),
      isStaff: false,
      isTest: isTestGuestFromNotionProps(row.properties) || isTestGuest({ name: fullName, normalizedName: normalize(fullName) }),
      invitedNyc: invited.includes('nyc'),
      invitedFrance: invited.includes('france'),
      mailStatusNyc: mail('NYC Invite Sent'),
      mailStatusFrance: mail('France Save the Date Sent'),
      thankYouSentNyc: checked(row, 'NYC Thank You Sent'),
      thankYouSentFrance: checked(row, 'France Thank You Sent'),
      giftFor: multi(row, 'Gift For').map((name) => needWedding(name, where(row))),
      notionRsvpStatus: status(row, 'RSVP'),
      notes: notesFor(row),
      ...created(row),
    };
  });

  const householdList = groups.map((group): Mapped['households'][number] => ({
    id: householdId(group),
    label:
      [...new Set(group.map((row) => text(row, 'Last Name').trim()).filter(Boolean))].join(' & ') ||
      text(group[0], 'First Name').trim(),
    createdAt: new Date(group[0].created_time),
  }));

  // ── Days and events ───────────────────────────────────────────────────────
  const dayRows = [...rowsOf(data, 'Wedding Timeline')].sort((a, b) =>
    `${day(a, 'Date') ?? '9'}${a.id}`.localeCompare(`${day(b, 'Date') ?? '9'}${b.id}`)
  );
  const constants = readBudgetConstants(data);
  const dayList = dayRows.map((row, index): Mapped['days'][number] => {
    const wedding = needWedding(select(row, 'Location'), where(row));
    return {
      id: row.id, wedding,
      name: text(row, 'Event'),
      date: day(row, 'Date'),
      status: status(row, 'Status'),
      bedCap: (wedding === 'france' ? constants.bedCaps[text(row, 'Event')] : undefined) ?? null,
      sortOrder: index,
      notes: withNotes(row),
      ...created(row),
    };
  });
  for (const name of Object.keys(constants.bedCaps)) {
    if (!dayList.some((item) => item.name === name && item.bedCap !== null)) {
      throw new Error(`The bed limit for "${name}" matches no France day.`);
    }
  }

  const eventList = rowsOf(data, 'Event Catalog').map((row): Mapped['events'][number] => {
    const type = select(row, 'Event Type');
    if (type !== 'Core' && type !== 'Optional') throw new Error(`Unknown event type "${type}" on ${where(row)}.`);
    return {
      id: row.id, type,
      wedding: needWedding(select(row, 'Wedding'), where(row)),
      dayId: single(row, 'Day'),
      name: text(row, 'Event Name'),
      nameFr: textOrNull(row, 'Event Name FR'),
      date: day(row, 'Event Date'),
      time: textOrNull(row, 'Time'),
      timeFr: textOrNull(row, 'Time FR'),
      startTime: textOrNull(row, 'Start Time'),
      duration: textOrNull(row, 'Duration'),
      location: textOrNull(row, 'Location'),
      locationFr: textOrNull(row, 'Location FR'),
      description: textOrNull(row, 'Description'),
      descriptionFr: textOrNull(row, 'Description FR'),
      showOnWebsite: checked(row, 'Show on Website'),
      notes: notesFor(row),
      ...created(row),
    };
  });

  // ── RSVPs ─────────────────────────────────────────────────────────────────
  const submissions = rowsOf(data, 'RSVP Responses').map((row): MappedSubmission => {
    const content = readResponse(row);
    return {
      replyKey: row.id,
      notionPageId: row.id,
      submitterId: responseSubmitter(data, row, content),
      lastEdited: new Date(row.last_edited_time),
      wedding: content.wedding,
      kind: 'import',
      channel: 'import',
      submittedAt: new Date(content.submittedAt),
      status: content.status,
      guestsAttending: content.guestsAttending,
      dietary: content.dietary,
      message: content.message,
      details: content.details,
      payload: row,
      notes: notesFor(row),
    };
  });
  const { answers, disagreements, linkReplies } = mapAnswers(data, householdOf);
  for (const { key, wedding, guests: linked, complete } of linkReplies) {
    submissions.push({
      replyKey: key,
      notionPageId: null,
      submitterId: linked[0].id,
      lastEdited: new Date(data.exportedAt),
      wedding,
      kind: 'import',
      channel: 'import',
      submittedAt: new Date(data.exportedAt),
      status: complete ? 'Attending' : 'Partial',
      guestsAttending: linked.map((guest) => guest.name).join(', '),
      details: {},
      payload: {
        key,
        source: 'Guest List › Events Attending',
        reason: 'Notion had no RSVP response for this household. These guests were linked to events by hand.',
        wedding,
        guests: linked,
      },
    });
  }

  // ── Corrections: guests, households and answers ───────────────────────────
  const corrections = correctionsFile === undefined ? null : readCorrections(correctionsFile, {
    guests: guestList, days: dayList, events: eventList,
    categories: rowsOf(data, 'Wedding Budget').map((row) => ({ id: row.id, name: text(row, 'Name') })),
    expenses: rowsOf(data, 'Wedding Expenses NEW YORK').map((row) => ({ id: row.id, wedding: 'nyc' as const })),
  });
  const corrected: string[] = [];
  const WEDDING_NAME = { nyc: 'New York', france: 'France' } as const;
  const eventNames = (ids: string[]) => ids.map((id) => eventList.find((event) => event.id === id)?.name ?? id).sort().join(', ') || 'no events';
  const inWords = (answer?: { attending: boolean | null; eventIds: string[]; stayingFriday: boolean; stayingSaturday: boolean }) => {
    if (!answer || answer.attending === null) return 'not replied';
    if (!answer.attending) return 'not attending';
    const nights = [answer.stayingFriday && 'Friday', answer.stayingSaturday && 'Saturday'].filter(Boolean);
    return `attending (${eventNames(answer.eventIds)}${nights.length ? `; staying ${nights.join(' and ')}` : ''})`;
  };
  for (const [guestId, wanted] of corrections?.guests ?? []) {
    const guest = guestList.find((row) => row.id === guestId)!;
    const why = wanted.comment ? ` ${wanted.comment}` : '';
    if (wanted.remove) {
      const answered = answers.filter((row) => row.guestId === guestId).map((row) => `${WEDDING_NAME[row.wedding]}: ${inWords(row)}`);
      corrected.push(`${guestId}: removed. ${wanted.remove} (Notion: ${answered.join('; ') || 'not replied'}).${why}`);
      guest.removedAt = corrections!.decidedAt;
      for (let at = answers.length - 1; at >= 0; at--) if (answers[at].guestId === guestId) answers.splice(at, 1);
      for (const item of disagreements) if (item.guestId === guestId && item.kind !== 'shared response') item.settled = true;
      continue;
    }
    for (const [flag, value] of Object.entries(wanted.flags) as [keyof typeof wanted.flags, boolean][]) {
      corrected.push(`${guestId}: ${value ? '' : 'not '}${{ isBaby: 'a baby', isChild: 'a child', isStaff: 'working the wedding, so never counted' }[flag]} (Notion: ${guest[flag] ? 'yes' : 'no'}).${why}`);
      guest[flag] = value;
    }
    if (wanted.household) {
      const from = guest.householdId;
      const to = householdOf.get(wanted.household)!;
      const others = (home: string) => guestList.filter((row) => row.householdId === home && row.id !== guestId).map((row) => row.id).join(', ') || 'nobody';
      if (from === to) corrected.push(`${guestId}: already in the household of ${wanted.household}.${why}`);
      else corrected.push(`${guestId}: household changed. Leaves ${others(from)}; joins ${others(to)}.${why}`);
      guest.householdId = to;
    }
    for (const wedding of ['nyc', 'france'] as const) {
      const column = wedding === 'nyc' ? 'invitedNyc' : 'invitedFrance';
      const invited = wanted.invited[wedding];
      if (invited !== undefined) {
        corrected.push(`${guestId}: ${invited ? 'invited' : 'not invited'} to ${WEDDING_NAME[wedding]} (Notion: ${guest[column] ? 'invited' : 'not invited'}).${why}`);
        guest[column] = invited;
      }
      const answer = wanted.answers[wedding];
      if (!answer) continue;
      const at = answers.findIndex((row) => row.guestId === guestId && row.wedding === wedding);
      const before = answers[at] as (typeof answers)[number] | undefined;
      if (before && !before.linksOnly && before.answeredAt > corrections!.cutoff) {
        corrected.push(`${guestId}: decided ${inWords(answer)} for ${WEDDING_NAME[wedding]}, but NOT applied: a newer reply came in on ${before.answeredAt.toISOString()} (${inWords(before)}).`);
        continue;
      }
      corrected.push(`${guestId}: ${inWords(answer)} for ${WEDDING_NAME[wedding]}${answer.receivedVia ? `, received by: ${answer.receivedVia}` : ''} (Notion: ${inWords(before)}).${why}`);
      for (const item of disagreements) {
        const about = item.wedding === wedding || (!item.wedding && item.kind === 'declined by hand');
        if (item.guestId === guestId && about && item.kind !== 'not invited' && item.kind !== 'shared response') item.settled = true;
      }
      if (at !== -1) answers.splice(at, 1);
      const { attending, eventIds, stayingFriday, stayingSaturday, receivedVia, repliedAt, note } = answer;
      if (attending === null) continue;
      const replyKey = stableId('correction', guestId, wedding);
      answers.push({
        guestId, wedding, attending, eventIds, stayingFriday, stayingSaturday, answeredAt: repliedAt, replyKey, linksOnly: false, corrected: true,
      });
      submissions.push({
        replyKey, notionPageId: null, submitterId: guestId, lastEdited: corrections!.decidedAt, wedding, kind: 'import', channel: 'import',
        receivedVia, submittedAt: repliedAt, status: attending ? 'Attending' : 'Declined',
        guestsAttending: attending ? `${guest.firstName} ${guest.lastName}`.trim() : '',
        details: {}, notes: note,
        payload: {
          key: replyKey, source: 'Corrections file', guestId, wedding, attending, eventIds, stayingFriday, stayingSaturday, receivedVia,
          receivedOn: repliedAt.toISOString().slice(0, 10), note,
        },
      });
    }
    for (const item of disagreements) {
      if (item.guestId === guestId && item.kind === 'not invited' && item.wedding && wanted.invited[item.wedding] !== undefined) item.settled = true;
    }
  }

  if (corrections) {
    const home = new Map(guestList.map((guest) => [guest.id!, guest]));
    for (const household of householdList) {
      const members = guestList.filter((guest) => guest.householdId === household.id && !guest.removedAt);
      const before = groups.find((group) => householdId(group) === household.id)!;
      if (members.length === before.length && before.every((row) => members.some((guest) => guest.id === row.id))) continue;
      // Kept even when empty, because its earlier replies still belong to it.
      if (!members.length) household.removedAt = corrections.decidedAt;
      else household.label = [...new Set(members.map((guest) => guest.lastName!.trim()).filter(Boolean))].join(' & ') || members[0].firstName!.trim();
    }
    for (const submission of submissions) {
      if (submission.payload && (submission.payload as { source?: string }).source === 'Corrections file') continue;
      const sentFrom = householdOf.get(submission.submitterId)!;
      if (home.get(submission.submitterId)!.householdId === sentFrom) continue;
      const stayed = guestList.find((guest) => guest.householdId === sentFrom && householdOf.get(guest.id!) === sentFrom);
      if (stayed) submission.submitterId = stayed.id!;
      else submission.sentFrom = sentFrom;
    }
  }

  // ── Guest list oddities, for Sam ──────────────────────────────────────────
  const decisions: MapResult['decisions'] = [];
  const decide = (heading: string, items: string[]) => items.length && decisions.push({ heading, items });
  const nycDays = dayList.filter((item) => item.wedding === 'nyc' && !corrections?.days.has(item.id!));
  if (nycDays.length > 1) {
    const about = nycDays.map((item) => {
      const costs = ['Wedding Expenses FRANCE', 'Wedding Expenses NEW YORK'].flatMap((name) => rowsOf(data, name))
        .filter((row) => relation(row, 'Wedding Timeline').includes(item.id!)).length;
      return `"${item.name}" (${item.date ?? 'no date'}): ${eventList.filter((event) => event.dayId === item.id).length} events, ${costs} expenses.`;
    });
    decide('New York has more than one day. Imported separately; should they be one?', about);
  }

  // ── Budget ────────────────────────────────────────────────────────────────
  const expense = (row: NotionRow, wedding: Wedding): Mapped['expenses'][number] => {
    const base = {
      id: row.id, wedding,
      name: text(row, 'Name'),
      categoryId: single(row, 'Category'),
      dayId: single(row, 'Wedding Timeline'),
      status: status(row, 'Status') ?? undefined,
      unitPrice: number(row, 'Unit Price'),
      perGuestPrice: checked(row, 'Per Guest Price'),
      adultOnly: checked(row, 'Adult Only'),
      childOnly: checked(row, 'Child Only'),
      excluded: checked(row, 'Exclude'),
      notes: withNotes(row),
      ...created(row),
    };
    if (wedding === 'nyc') return base;
    const rule = select(row, 'Pricing Rule');
    if (rule !== null && !isPricingRule(rule)) throw new Error(`Unknown pricing rule "${rule}" on ${where(row)}.`);
    return {
      ...base,
      vendorId: single(row, 'Vendor'),
      contractQty: number(row, 'Contract Qty'),
      pricingRule: rule,
      paidDirectly: number(row, 'Paid Directly'),
      dueDate: day(row, 'Due Date'),
      foodSelections: multi(row, 'Food Selection'),
    };
  };
  const expenseList = [
    ...rowsOf(data, 'Wedding Expenses FRANCE').map((row) => expense(row, 'france')),
    ...rowsOf(data, 'Wedding Expenses NEW YORK').map((row) => expense(row, 'nyc')),
  ];
  for (const [id, { fields, note }] of corrections?.expenses.change ?? []) {
    const row = expenseList.find((item) => item.id === id)! as Record<string, unknown>;
    const changes = Object.entries(fields).map(([column, value]) => `${column} ${row[column] ?? 'empty'} → ${value ?? 'empty'}`);
    corrected.push(`New York expense "${row.name}" changed: ${changes.join(', ') || 'note only'}. ${note}`.trim());
    Object.assign(row, fields, note && { notes: [row.notes, `## Correction\n\n${note}`].filter(Boolean).join('\n\n') });
  }
  for (const [id, { fields, note }] of corrections?.expenses.add ?? []) {
    expenseList.push({ ...fields, id, wedding: 'nyc', name: String(fields.name), notes: note, createdAt: corrections!.decidedAt });
    corrected.push(`New York expense "${fields.name}" added: ${fields.unitPrice ?? 'no price'}. ${note}`.trim());
  }
  for (const [id, why] of corrections?.expenses.remove ?? []) {
    const row = expenseList.find((item) => item.id === id)!;
    row.removedAt = corrections!.decidedAt;
    corrected.push(`New York expense "${row.name}" (${row.unitPrice ?? 'no price'}) removed. ${why}`.trim());
  }
  for (const [id, { mergeInto, reason }] of corrections?.days ?? []) {
    const [from, to] = [id, mergeInto].map((one) => dayList.find((item) => item.id === one)!);
    const moved = [eventList, expenseList].map((list) => {
      const rows = list.filter((row) => row.dayId === id);
      for (const row of rows) row.dayId = mergeInto;
      return rows.length;
    });
    from.removedAt = corrections!.decidedAt;
    corrected.push(`Day "${from.name}" (${from.date ?? 'no date'}) merged into "${to.name}" (${to.date ?? 'no date'}): ${moved[0]} events and ${moved[1]} expenses moved. ${reason}`);
    if (from.notes) corrected.push(`Day "${from.name}" has notes. They stay on the hidden day and were not copied.`);
  }
  const categoryList = [...rowsOf(data, 'Wedding Budget')]
    .sort((a, b) => titleOf(a).localeCompare(titleOf(b)))
    .map((row, index) => ({
      id: row.id, name: text(row, 'Name'), franceBudget: number(row, 'France Budget (€)'), sortOrder: index,
      notes: notesFor(row), ...created(row),
    }));
  const vendorList = rowsOf(data, 'Vendors FRANCE').map((row) => ({
    id: row.id, wedding: 'france' as const, name: text(row, 'Name'), contact: textOrNull(row, 'Contact'),
    notes: withNotes(row), ...created(row),
  }));
  const paymentList = rowsOf(data, 'Payments FRANCE').map((row) => {
    const vendorId = single(row, 'Vendor');
    const amount = number(row, 'Amount');
    if (!vendorId || amount === null) throw new Error(`Payment ${where(row)} needs a vendor and an amount.`);
    return {
      id: row.id, vendorId, amount, title: text(row, 'Payment'), paidOn: day(row, 'Date'),
      method: select(row, 'Method'), notes: withNotes(row), ...created(row),
    };
  });
  const tierList = constants.tiers.map(({ rule, minGuests, amount }) => {
    if (!isPricingRule(rule)) throw new Error(`Unknown pricing rule "${rule}" in the Amount formula.`);
    return { id: stableId('price-tier', rule, String(minGuests)), rule, minGuests, amount };
  });
  const LABELS = {
    turnout: 'Share of invited guests expected to come',
    nightlyRepayment: 'What each guest repays per night, in euros',
    franceNights: 'Nights an average guest living in France stays',
    otherNights: 'Nights an average guest from elsewhere stays',
  };
  const assumptionList = Object.entries(LABELS).map(([key, label]) => ({
    key, label, value: constants.assumptions[key as keyof typeof LABELS],
  }));
  const estimateList = [...rowsOf(data, 'Wedding Estimate - Margaux & Sam')]
    .sort((a, b) => (select(a, 'Day') ?? '~').localeCompare(select(b, 'Day') ?? '~') || byAge(a, b))
    .map((row, index) => ({
      id: row.id, name: text(row, 'Name'), day: select(row, 'Day'), type: select(row, 'Type'),
      status: status(row, 'Status'), totalTtc: number(row, 'Total TTC (€)'),
      properties: Object.fromEntries(Object.entries(row.properties).map(([key, value]) => [key, plainValue(value)])),
      sortOrder: index, notes: withNotes(row), ...created(row),
    }));
  for (const row of rowsOf(data, 'Budget Overview FRANCE')) {
    if (pageText(row)) throw new Error(`Budget Overview row ${where(row)} has text, which has nowhere to go.`);
  }
  for (const [column, why] of Object.entries(DROPPED)) remarks.push(`Not imported on purpose: ${column}, because ${why}.`);
  remarks.push('"Budget Overview FRANCE" holds only totals. Postgres calculates them, so its rows are not stored.');

  // ── Planning ──────────────────────────────────────────────────────────────
  const taskList = rowsOf(data, 'Schedule & Tasks').map((row): Mapped['tasks'][number] => {
    const state = status(row, 'Done');
    if (state !== 'Not started' && state !== 'Scheduled' && state !== 'In progress' && state !== 'Done') {
      throw new Error(`Unknown task status "${state}" on ${where(row)}.`);
    }
    const when = prop(row, 'Date', 'date').date;
    if ([when?.start, when?.end].some((value) => value && value.length !== 10)) {
      throw new Error(`Task ${where(row)} has a time of day, which has no column.`);
    }
    return {
      id: row.id, name: text(row, 'Name'), who: multi(row, 'Who'), status: state,
      date: when?.start ?? null, endDate: when?.end ?? null, wedding: weddingOf(select(row, 'Select'), where(row)),
      notes: notesFor(row), ...created(row),
    };
  });
  const clock = (row: NotionRow) => {
    const match = text(row, 'Start Time').match(/(\d+):(\d+)\s*([AP])M/i);
    return match ? ((Number(match[1]) % 12) + (match[3].toUpperCase() === 'P' ? 12 : 0)) * 60 + Number(match[2]) : 9999;
  };
  const itineraryList = [...rowsOf(data, 'Wedding Day Itinerary')]
    .sort((a, b) => clock(a) - clock(b) || byAge(a, b))
    .map((row, index) => ({
      id: row.id, name: text(row, 'Event'), startTime: textOrNull(row, 'Start Time'), duration: textOrNull(row, 'Duration'),
      locations: multi(row, 'Location'), people: multi(row, "Who's Involved?"), sortOrder: index,
      notes: notesFor(row), ...created(row),
    }));
  const giftRows = rowsOf(data, 'Registry Gifts & Thank-You Notes');
  const giftList = giftRows.map((row) => ({
    id: row.id, name: text(row, 'Gift / Item'), recordType: select(row, 'Record Type'), source: select(row, 'Gift Source'),
    receivedDate: day(row, 'Received Date'), amount: number(row, 'Amount'),
    deliveryStatus: select(row, 'Delivery / Cash Status'), itemUrl: prop(row, 'Registry Item Link', 'url').url,
    guestNote: textOrNull(row, 'Guest Note'), thankYouStatus: status(row, 'Thank-You Status'),
    thankYouLanguage: select(row, 'Thank-You Language'), acknowledgement: select(row, 'Acknowledgement Text'),
    notes: withNotes(row), ...created(row),
  }));
  const tableRows = [...rowsOf(data, 'Seating Chart')].sort((a, b) =>
    titleOf(a).localeCompare(titleOf(b), 'en', { numeric: true })
  );
  // Notion has a trailing space in this column's name.
  const seatColumn = Object.keys(database(data, 'Seating Chart').schema.properties).find((key) => key.trim() === 'Guest List')!;

  // ── Planning pages ────────────────────────────────────────────────────────
  const venueRows = new Set(rowsOf(data, 'Venue Comparisons').map((row) => row.id));
  const planningRows = [
    ...Object.values(data.pages).map(({ page }) => page).filter((page) => !page.parent.database_id),
    ...rowsOf(data, 'Wedding Plan Overview'),
    ...rowsOf(data, 'Venue Comparisons'),
  ];
  const parentOf = (row: NotionRow): string | null => {
    const { type, page_id, block_id, database_id } = row.parent;
    if (type === 'workspace') return null;
    const found = page_id ?? blocks.get(block_id ?? database_id ?? '')?.pageId;
    if (!found) throw new Error(`Can't find the page that holds ${where(row)}.`);
    return found;
  };
  const childOrder = (row: NotionRow): number => {
    const parent = parentOf(row);
    let position = -1;
    let index = 0;
    const walk = (list: NotionBlock[]) => {
      for (const block of list) {
        index++;
        if (block.id === row.id) position = index;
        walk(block.children ?? []);
      }
    };
    walk((parent && data.pages[parent]?.blocks) || []);
    return position === -1 ? Number.MAX_SAFE_INTEGER : position;
  };
  const pageList: Mapped['planningPages'] = [];
  const addPages = (parentId: string | null) => {
    planningRows
      .filter((row) => parentOf(row) === parentId)
      .sort((a, b) => childOrder(a) - childOrder(b) || titleOf(a).localeCompare(titleOf(b)) || byAge(a, b))
      .forEach((row, index) => {
        const venue = venueRows.has(row.id);
        const cost = venue ? number(row, 'Estimated Cost') : null;
        pageList.push({
          id: row.id, parentId, title: titleOf(row), body: pageText(row), sortOrder: index,
          notes: [
            venue && multi(row, 'Type').length ? `Type: ${multi(row, 'Type').join(', ')}` : '',
            cost === null ? '' : `Estimated Cost: ${cost}`,
          ].filter(Boolean).join('\n\n'),
          ...created(row),
        });
        addPages(row.id);
      });
  };
  addPages(null);
  if (pageList.length !== planningRows.length) throw new Error('Some planning pages are not connected to the main page.');

  // ── Files ─────────────────────────────────────────────────────────────────
  const owners = new Map<string, Owner>();
  const own = (table: Owner, rows: { id?: string }[]) => rows.forEach((row) => row.id && owners.set(row.id, table));
  own('expenses', expenseList); own('vendors', vendorList); own('payments', paymentList); own('tasks', taskList);
  own('gifts', giftList); own('events', eventList); own('itinerary_items', itineraryList);
  own('planning_pages', pageList); own('estimate_archive', estimateList);
  const links = new Map<string, Mapped['fileLinks'][number]>();
  const unmatchedFiles: MatchedFile[] = [];
  for (const file of files) {
    if (!file.docsPath) {
      unmatchedFiles.push(file);
      continue;
    }
    // A table's own banner belongs to the page the table is on.
    const ownerId = owners.has(file.ownerId) ? file.ownerId : blocks.get(file.ownerId)?.pageId;
    const ownerTable = ownerId && owners.get(ownerId);
    if (!ownerId || !ownerTable) throw new Error(`"${file.name}" belongs to ${file.ownerId}, which can't have files.`);
    const id = stableId('file', ownerId, file.checksum);
    if (!links.has(id)) links.set(id, { id, ownerTable, ownerId, name: file.name, path: file.docsPath });
    if (file.copies.length) remarks.push(`"${file.docsPath}" is also at: ${file.copies.join('; ')}. Recorded the first.`);
  }

  for (const row of guestRows) {
    const odd = ['First Name', 'Last Name', 'Name of Guest', 'Also Known As', 'Envelope Names', 'Car', 'Dietary Needs'].filter(
      (column) => text(row, column) && text(row, column).split('\n').some((line) => line !== line.trim())
    );
    if (odd.length) remarks.push(`Extra spaces kept as stored in ${odd.join(', ')} of ${where(row)}.`);
  }
  for (const [name, { rows }] of Object.entries(data.databases)) {
    const blank = rows.filter((row) => !titleOf(row).trim());
    if (blank.length && name !== 'Budget Overview FRANCE') {
      remarks.push(`"${name}" has ${blank.length} untitled row(s), imported as they are: ${blank.map((row) => row.id).join(', ')}.`);
    }
  }

  return {
    rows: {
      households: householdList,
      guests: guestList,
      days: dayList,
      events: eventList,
      submissions,
      answers,
      budgetCategories: categoryList,
      vendors: vendorList,
      expenses: expenseList,
      payments: paymentList,
      priceTiers: tierList,
      budgetAssumptions: assumptionList,
      estimateArchive: estimateList,
      tasks: taskList,
      itineraryItems: itineraryList,
      planningPages: pageList,
      fileLinks: [...links.values()],
      gifts: giftList,
      giftGuests: giftRows.flatMap((row) => relation(row, 'Guest List Link').map((guestId) => ({ giftId: row.id, guestId }))),
      seatingTables: tableRows.map((row, index) => ({
        id: row.id, name: text(row, 'Name'), sortOrder: index, notes: notesFor(row), ...created(row),
      })),
      seats: tableRows.flatMap((row) =>
        relation(row, seatColumn).map((guestId, index) => ({
          id: stableId('seat', row.id, guestId), tableId: row.id, guestId, position: index + 1,
        }))
      ),
    },
    disagreements,
    decisions,
    corrections,
    corrected,
    unmatchedFiles,
    remarks: [...new Set(remarks)],
  };
}

/** Text blocks of a page in order, for checking that none went missing. */
export function pageTexts(data: NotionExport, pageId: string): string[] {
  const index = indexBlocks(data);
  const found: string[] = [];
  const walk = (list: NotionBlock[]) => {
    for (const block of list) {
      const value = blockValue(block);
      for (const part of [...(value.rich_text ?? []), ...(value.caption ?? []), ...(value.cells ?? []).flat()]) {
        if (part.plain_text.trim()) found.push(part.plain_text.trim());
      }
      let children = block.children ?? [];
      if (!children.length && value.synced_from?.block_id) children = index.get(value.synced_from.block_id)?.block.children ?? [];
      walk(children);
    }
  };
  walk(data.pages[pageId]?.blocks ?? []);
  return found;
}
