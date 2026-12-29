#!/usr/bin/env -S npx tsx
/**
 * Proves that `src/lib/budget/` gives the numbers Notion shows.
 *
 *   npx tsx scripts/prove-budget.ts scripts/output/notion-export-<date>
 *
 * Reads only the stored facts from an export made by `export-notion.mjs`, works
 * everything out, and compares it with every formula and rollup in the budget's
 * eight tables. Money must match to the cent. It then shows what each of Notion's
 * counting quirks is worth. Exits 1 if anything differs.
 *
 * PRIVACY: the terminal shows totals and row IDs only. Guest names go to
 * `scripts/output/`, which is gitignored.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ageGroup,
  calculateBudget,
  DEFAULT_ASSUMPTIONS,
  DEFAULT_BED_CAPS,
  DEFAULT_PRICE_TIERS,
  franceRsvp,
  isInvited,
  isPending,
  nightWeight,
  NOTION_RULES,
  paidHeads,
  PENDING_STATUSES,
  PER_WEDDING_RULES,
  thankYouStatus,
  VIEWS,
  warningText,
  type Budget,
  type BudgetInput,
  type CountingRules,
  type FranceRsvp,
  type GuestFacts,
  type PricingRule,
  type ThankYouStatus,
  type Wedding,
} from '../src/lib/budget';
import { toCents } from '../src/lib/budget/rounding';
import { isTestGuest } from '../src/lib/test-guests';

// ── Reading the export ──────────────────────────────────────────────────────

interface Property {
  type: string;
  [key: string]: unknown;
}
interface Row {
  id: string;
  properties: Record<string, Property>;
}
interface Column {
  type: string;
  formula?: { expression: string };
  rollup?: { function: string; relation_property_name: string; rollup_property_name: string };
}
interface Table {
  name: string;
  columns: Record<string, Column>;
  rows: Row[];
}

const folder = process.argv[2] && resolve(process.argv[2]);
if (!folder) {
  console.error('Usage: npx tsx scripts/prove-budget.ts <export folder>');
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as { exportedAt: string };
const exportedAt = new Date(manifest.exportedAt);
const files = readdirSync(join(folder, 'databases')).filter((file) => file.endsWith('.json'));

function readTable(name: string): Table {
  const matches = files.filter((file) => file.startsWith(`${name} `));
  if (matches.length !== 1) throw new Error(`Expected one "${name}" file in the export, found ${matches.length}.`);
  const { schema, rows } = JSON.parse(readFileSync(join(folder as string, 'databases', matches[0]), 'utf8')) as {
    schema: { properties: Record<string, Column> };
    rows: Row[];
  };
  return { name, columns: schema.properties, rows };
}

const TABLES = {
  france: readTable('Wedding Expenses FRANCE'),
  nyc: readTable('Wedding Expenses NEW YORK'),
  vendors: readTable('Vendors FRANCE'),
  payments: readTable('Payments FRANCE'),
  categories: readTable('Wedding Budget'),
  overview: readTable('Budget Overview FRANCE'),
  days: readTable('Wedding Timeline'),
  events: readTable('Event Catalog'),
  guests: readTable('Guest List'),
  responses: readTable('RSVP Responses'),
};

function property(row: Row, name: string): Property {
  const found = row.properties[name];
  if (!found) throw new Error(`Row ${row.id} has no "${name}" property.`);
  return found;
}
function plain(value: Property): unknown {
  const inner = value[value.type];
  switch (value.type) {
    case 'title':
    case 'rich_text':
      return (inner as { plain_text: string }[]).map((part) => part.plain_text).join('');
    case 'select':
    case 'status':
      return (inner as { name: string } | null)?.name ?? null;
    case 'multi_select':
      return (inner as { name: string }[]).map((option) => option.name);
    case 'date':
      return (inner as { start: string } | null)?.start ?? null;
    case 'relation':
      if (value.has_more) throw new Error('The export cut a relation short, so its counts would be wrong.');
      return (inner as { id: string }[]).map((page) => page.id);
    case 'formula':
    case 'rollup': {
      const result = inner as Property;
      if (result.type !== 'array') return result[result.type] ?? null;
      return (result.array as Property[]).map(plain).flat().sort();
    }
    default:
      return inner ?? null;
  }
}
const read = <T>(row: Row, name: string) => plain(property(row, name)) as T;
const number = (row: Row, name: string) => read<number | null>(row, name);
const cents = (row: Row, name: string) => toCents(number(row, name));
const flag = (row: Row, name: string) => read<boolean>(row, name);
const links = (row: Row, name: string) => read<string[]>(row, name);
function onlyLink(row: Row, name: string): string | null {
  const ids = links(row, name);
  if (ids.length > 1) throw new Error(`Row ${row.id} has ${ids.length} "${name}" links. The new system stores one.`);
  return ids[0] ?? null;
}
function weddingOf(name: string | null): Wedding {
  if (name === 'France') return 'france';
  if (name === 'NYC' || name === 'New York') return 'nyc';
  throw new Error(`Unknown wedding "${name}".`);
}

// ── The export's facts, in the budget's own shape ───────────────────────────

const replies = new Map<string, Set<Wedding>>();
for (const response of TABLES.responses.rows) {
  for (const guestId of links(response, 'Guest')) {
    const seen = replies.get(guestId) ?? new Set();
    replies.set(guestId, seen.add(weddingOf(read(response, 'Event'))));
  }
}

// Trimmed because Notion's API trims formula results, and some last names are empty.
const fullName = (row: Row) => `${read<string>(row, 'First Name')} ${read<string>(row, 'Last Name')}`.trim();

/**
 * Notion stores a link on both rows, and the two sides can disagree. Its headcounts
 * read the day's side, so that is the side used here.
 */
const daysByGuest = new Map<string, string[]>();
for (const day of TABLES.days.rows) {
  for (const guestId of links(day, 'Guest List')) {
    daysByGuest.set(guestId, [...(daysByGuest.get(guestId) ?? []), day.id]);
  }
}
const oneSidedDays = TABLES.guests.rows.flatMap((row) => {
  const fromDay = daysByGuest.get(row.id) ?? [];
  const fromGuest = links(row, 'Days Invited');
  return [...fromDay.filter((id) => !fromGuest.includes(id)), ...fromGuest.filter((id) => !fromDay.includes(id))].map(
    (dayId) => ({ guestId: row.id, dayId })
  );
});

function guestFacts(row: Row): GuestFacts {
  const invitations = read<string[]>(row, 'Event Invitations');
  return {
    id: row.id,
    country: read(row, 'Country'),
    isChild: flag(row, 'Is Child'),
    isBaby: flag(row, 'Is Baby'),
    isTest: isTestGuest({ name: fullName(row) }),
    isStaff: false,
    invited: { nyc: invitations.includes('NYC'), france: invitations.includes('France') },
    disabled: { nyc: false, france: false },
    notionDayIds: daysByGuest.get(row.id) ?? [],
    eventIds: links(row, 'Events Attending'),
    replies: Object.fromEntries([...(replies.get(row.id) ?? [])].map((wedding) => [wedding, 'answered' as const])),
    stayingFriday: flag(row, 'Staying Fri Night'),
    stayingSaturday: flag(row, 'Staying Sat Night'),
    notionRsvpStatus: read(row, 'RSVP'),
    giftFor: read<string[]>(row, 'Gift For').map(weddingOf),
    giftIds: links(row, 'Gifts'),
    thankYouSent: { nyc: flag(row, 'NYC Thank You Sent'), france: flag(row, 'France Thank You Sent') },
  };
}

const BED_CAPS: Record<string, number> = { Friday: DEFAULT_BED_CAPS.friday, Saturday: DEFAULT_BED_CAPS.saturday };

const input: BudgetInput = {
  guests: TABLES.guests.rows.map(guestFacts),
  days: TABLES.days.rows.map((row) => ({
    id: row.id,
    wedding: weddingOf(read(row, 'Location')),
    name: read(row, 'Event'),
    date: read(row, 'Date'),
    bedCap: BED_CAPS[read<string>(row, 'Event')] ?? null,
  })),
  events: TABLES.events.rows.map((row) => ({
    id: row.id,
    wedding: weddingOf(read(row, 'Wedding')),
    type: read<string>(row, 'Event Type') === 'Optional' ? ('Optional' as const) : ('Core' as const),
    dayId: onlyLink(row, 'Day'),
  })),
  categories: TABLES.categories.rows.map((row) => ({
    id: row.id,
    name: read(row, 'Name'),
    franceBudgetCents: cents(row, 'France Budget (€)'),
  })),
  vendors: TABLES.vendors.rows.map((row) => ({ id: row.id, wedding: 'france' as const, name: read(row, 'Name') })),
  payments: TABLES.payments.rows.flatMap((row) => {
    const vendorId = onlyLink(row, 'Vendor');
    return vendorId ? [{ vendorId, amountCents: cents(row, 'Amount') ?? 0 }] : [];
  }),
  expenses: (['france', 'nyc'] as const).flatMap((wedding) =>
    TABLES[wedding].rows.map((row) => ({
      id: row.id,
      wedding,
      name: read<string>(row, 'Name'),
      categoryId: onlyLink(row, 'Category'),
      vendorId: wedding === 'france' ? onlyLink(row, 'Vendor') : null,
      dayId: onlyLink(row, 'Wedding Timeline'),
      unitPriceCents: cents(row, 'Unit Price'),
      contractQty: wedding === 'france' ? number(row, 'Contract Qty') : null,
      perGuestPrice: flag(row, 'Per Guest Price'),
      adultOnly: flag(row, 'Adult Only'),
      childOnly: flag(row, 'Child Only'),
      excluded: flag(row, 'Exclude'),
      pricingRule: wedding === 'france' ? read<PricingRule | null>(row, 'Pricing Rule') : null,
      paidDirectlyCents: wedding === 'france' ? cents(row, 'Paid Directly') : null,
    }))
  ),
  tiers: [...DEFAULT_PRICE_TIERS],
  assumptions: DEFAULT_ASSUMPTIONS,
};

// ── Comparing ───────────────────────────────────────────────────────────────

type Kind = 'cents' | 'exact';
interface Difference {
  table: string;
  row: string;
  column: string;
  notion: unknown;
  ours: unknown;
}
const differences: Difference[] = [];
const covered = new Map<Table, Set<string>>();
let compared = 0;

function check(table: Table, row: Row, column: string, ours: unknown, kind: Kind = 'exact') {
  covered.set(table, (covered.get(table) ?? new Set()).add(column));
  compared += 1;
  const shown = read<unknown>(row, column);
  let notion = shown;
  if (kind === 'cents') notion = toCents(shown as number | null);
  // Notion adds binary fractions, so 142.8 arrives as 142.79999999999967.
  else if (typeof shown === 'number') notion = Number(shown.toFixed(6));
  const expected = typeof ours === 'number' ? Number(ours.toFixed(6)) : ours;
  if (JSON.stringify(notion) !== JSON.stringify(expected)) {
    differences.push({ table: table.name, row: row.id, column, notion, ours });
  }
}

function found<T>(map: ReadonlyMap<string, T>, id: string): T {
  const value = map.get(id);
  if (value === undefined) throw new Error(`Nothing was calculated for ${id}.`);
  return value;
}

const notion = calculateBudget(input, NOTION_RULES);
const { days: dayCounts, events: eventCounts } = notion.headcounts;
const daysById = new Map(input.days.map((day) => [day.id, day]));
const eventsById = new Map(input.events.map((event) => [event.id, event]));
const guestsById = new Map(input.guests.map((guest) => [guest.id, guest]));

for (const row of TABLES.guests.rows) {
  const guest = found(guestsById, row.id);
  const age = ageGroup(guest);
  const pending = PENDING_STATUSES.includes(guest.notionRsvpStatus ?? '');
  const one = (yes: boolean) => (yes ? 1 : 0);
  const put = (column: string, ours: unknown) => check(TABLES.guests, row, column, ours);
  const attending = guest.eventIds.map((id) => found(eventsById, id));
  const thanks = found(thankYouStatus(input, exportedAt), guest.id);
  const thanksText: Record<ThankYouStatus, string> = {
    'not-needed': 'Not needed',
    sent: '✅ Sent',
    'to-send': '✏️ To send',
  };
  const rsvpText: Record<FranceRsvp, string> = {
    'not-invited': 'Not invited',
    accepted: '✅ Accepted',
    partial: '🟡 Partial',
    declined: '❌ Declined',
    'no-response': '⏳ No response',
  };
  put('Full Name', fullName(row));
  put('Age Group', { adult: 'Adult', child: 'Child (<18)', baby: 'Baby' }[age]);
  put('Headcount Adult', one(age === 'adult'));
  put('Headcount Child', one(age === 'child'));
  put('Headcount Baby', one(age === 'baby'));
  put('Headcount Pending Adult', one(pending && age === 'adult'));
  put('Headcount Pending Child', one(pending && age === 'child'));
  put('Headcount Staying Fri', one(guest.stayingFriday && age !== 'baby'));
  put('Headcount Staying Sat', one(guest.stayingSaturday && age !== 'baby'));
  put('Est Night Weight', nightWeight(guest, input.assumptions));
  put('France Days Invited', guest.notionDayIds!.filter((id) => found(daysById, id).wedding === 'france').length);
  put(
    'France Core Events Attending',
    attending.filter((event) => event.wedding === 'france' && event.type === 'Core').length
  );
  put('Weddings Attended', attending.map((event) => (event.wedding === 'france' ? 'France' : 'New York')).sort());
  put(
    'RSVP Events Answered',
    Object.keys(guest.replies)
      .map((wedding) => (wedding === 'france' ? 'France' : 'NYC'))
      .sort()
  );
  put('France RSVP', rsvpText[franceRsvp(guest, daysById, eventsById, NOTION_RULES)]);
  put('Owes NYC Thank You', thanks.nyc !== 'not-needed');
  put('Owes France Thank You', thanks.france !== 'not-needed');
  put('NYC Thank You Status', thanksText[thanks.nyc]);
  put('France Thank You Status', thanksText[thanks.france]);
}

for (const row of TABLES.events.rows) {
  const heads = found(eventCounts, row.id);
  const event = found(eventsById, row.id);
  const core = event.type === 'Core';
  const put = (column: string, ours: unknown) => check(TABLES.events, row, column, ours);
  put('Confirmed Adults', heads.adults);
  put('Confirmed Children', heads.children);
  put('Confirmed Babies', heads.babies);
  put('Confirmed Heads', heads.adults + heads.children + heads.babies);
  put('Core Confirmed Adults', core ? heads.adults : 0);
  put('Core Confirmed Children', core ? heads.children : 0);
  put('France Core Flag', core && event.wedding === 'france' ? 1 : 0);
}

for (const row of TABLES.days.rows) {
  const day = found(dayCounts, row.id);
  const listed = input.guests.filter((guest) => guest.notionDayIds!.includes(row.id));
  const staying = (night: 'stayingFriday' | 'stayingSaturday') =>
    listed.filter((guest) => guest[night] && !guest.isBaby).length;
  const put = (column: string, ours: unknown) => check(TABLES.days, row, column, ours);
  put('France Day Flag', found(daysById, row.id).wedding === 'france' ? 1 : 0);
  put('Invited Adults (raw)', day.invited.adults);
  put('Invited Children (raw)', day.invited.children);
  put('Pending Adults', day.pending.adults);
  put('Pending Children', day.pending.children);
  put('Confirmed Adults (raw)', day.confirmed.adults);
  put('Confirmed Children (raw)', day.confirmed.children);
  put('Confirmed Adults', day.confirmed.adults);
  put('Confirmed Children', day.confirmed.children);
  put('Confirmed Guests', paidHeads(day.confirmed));
  put('Projected Adults', day.projected.adults);
  put('Projected Children', day.projected.children);
  put('Projected Guests', paidHeads(day.projected));
  put('Est Adults (75%)', day.estimated.adults);
  put('Est Children (75%)', day.estimated.children);
  put('Staying Fri (raw)', staying('stayingFriday'));
  put('Staying Sat (raw)', staying('stayingSaturday'));
  put('Housed Guests', day.housed.confirmed);
  put('Night Weight (raw)', listed.reduce((total, guest) => total + nightWeight(guest, input.assumptions), 0));
  put('Est Housed', day.housed.estimated);
}

const expensesById = new Map(input.expenses.map((expense) => [expense.id, expense]));
for (const row of TABLES.france.rows) {
  const line = found(notion.france.expenses, row.id);
  const { dayId, vendorId } = found(expensesById, row.id);
  const day = dayId ? found(dayCounts, dayId) : undefined;
  const vendor = vendorId ? found(notion.france.vendors, vendorId) : undefined;
  const put = (column: string, ours: unknown, kind?: Kind) => check(TABLES.france, row, column, ours, kind);
  put('Day Confirmed Adults', day?.confirmed.adults ?? 0);
  put('Day Confirmed Children', day?.confirmed.children ?? 0);
  put('Day Projected Adults', day?.projected.adults ?? 0);
  put('Day Projected Children', day?.projected.children ?? 0);
  put('Day Est Adults', day?.estimated.adults ?? 0);
  put('Day Est Children', day?.estimated.children ?? 0);
  put('Day Housed Guests', day?.housed.confirmed ?? 0);
  put('Day Est Housed', day?.housed.estimated ?? 0);
  put('Units', line.projected.units);
  put('Confirmed Units', line.confirmed.units);
  put('Est Units', line.estimate.units);
  put('Amount', line.projected.cents, 'cents');
  put('Confirmed Amount', line.confirmed.cents, 'cents');
  put('Est Amount', line.estimate.cents, 'cents');
  put('Vendor Billed (raw)', vendor?.billedCents ?? 0, 'cents');
  put('Vendor Paid (raw)', vendor?.paidCents ?? 0, 'cents');
  put('Vendor Share Paid', line.vendorShareCents, 'cents');
  put('Total Paid', line.paidCents, 'cents');
  put('Balance Due', line.balanceCents, 'cents');
}

for (const row of TABLES.nyc.rows) {
  const { projected } = found(notion.nyc.expenses, row.id);
  check(TABLES.nyc, row, 'Units', projected.units);
  // Without units Notion shows a blank amount rather than 0.
  check(TABLES.nyc, row, 'Amount', projected.units === null ? null : projected.cents, 'cents');
}

for (const row of TABLES.vendors.rows) {
  const vendor = found(notion.france.vendors, row.id);
  const put = (column: string, ours: unknown, kind: Kind = 'cents') => check(TABLES.vendors, row, column, ours, kind);
  put('Billed (raw)', vendor.billedCents);
  put('Billed Total', vendor.billedCents);
  put('Paid (raw)', vendor.paidCents);
  put('Paid to Date', vendor.paidCents);
  put('Balance Due', vendor.balanceCents);
  put('% Paid', vendor.percentPaid, 'exact');
}

for (const row of TABLES.categories.rows) {
  const category = found(notion.france.categories, row.id);
  const put = (column: string, ours: unknown, kind: Kind = 'cents') => check(TABLES.categories, row, column, ours, kind);
  put('France Projected (€)', category.projectedCents);
  put('France Confirmed (€)', category.confirmedCents);
  put('France Estimate (€)', category.estimateCents);
  put('France Paid (€)', category.paidCents);
  put('France Balance Due (€)', category.balanceCents);
  put('France Remaining (€)', category.remainingCents);
  put('Percentage', category.percentUsed, 'exact');
  put('Warning', warningText(category), 'exact');
}

for (const row of TABLES.overview.rows) {
  // One row links to every France expense. The other is an empty row somebody added.
  const linked = links(row, 'Wedding Expenses').length;
  if (linked !== 0 && linked !== TABLES.france.rows.length) {
    throw new Error(`An overview row links to ${linked} of ${TABLES.france.rows.length} expenses.`);
  }
  const { overview } = notion.france;
  const put = (column: string, ours: number) => check(TABLES.overview, row, column, linked ? ours : 0, 'cents');
  put('Total Expenses', overview.projectedCents);
  put('Total Confirmed', overview.confirmedCents);
  put('Estimated Total (rooms backed out)', overview.estimateCents);
  put('Total Paid', overview.paidCents);
  put('Total Balance Due', overview.balanceCents);
}

/** A formula somebody edits in Notion would make this proof prove the wrong thing. */
const FORMULAS_FINGERPRINT = '834298faa9e4eca0';
const calculated = Object.values(TABLES).map((table) => ({
  table,
  columns: Object.entries(table.columns)
    .filter(([, column]) => column.type === 'formula' || column.type === 'rollup')
    .sort(([a], [b]) => (a < b ? -1 : 1)),
}));
const fingerprint = createHash('sha256')
  .update(
    JSON.stringify(
      calculated.map(({ table, columns }) => [
        table.name,
        columns.map(([name, { formula, rollup }]) => [
          name,
          formula?.expression ?? [rollup?.function, rollup?.relation_property_name, rollup?.rollup_property_name],
        ]),
      ])
    )
  )
  .digest('hex')
  .slice(0, 16);
const uncovered = calculated.flatMap(({ table, columns }) =>
  columns.filter(([name]) => !covered.get(table)?.has(name)).map(([name]) => `${table.name}: ${name}`)
);

// ── What each quirk is worth ────────────────────────────────────────────────

const euros = (value: number) => `€${(value / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
const dollars = (value: number) => euros(value).replace('€', '$');

function moneyChange(budget: Budget, from: Budget) {
  const change = (wedding: Wedding) => ({
    projected: budget[wedding].overview.projectedCents - from[wedding].overview.projectedCents,
    confirmed: budget[wedding].overview.confirmedCents - from[wedding].overview.confirmedCents,
    estimate: budget[wedding].overview.estimateCents - from[wedding].overview.estimateCents,
  });
  return { france: change('france'), nyc: change('nyc') };
}
const show = (change: { projected: number; confirmed: number; estimate: number }, format: typeof euros) =>
  `projected ${format(change.projected)}, confirmed ${format(change.confirmed)}, estimate ${format(change.estimate)}`;

const SWITCHES: [string, Partial<CountingRules>][] = [
  ['Pending: from replies to either wedding', { pending: 'any-wedding' }],
  ['Pending: counted per wedding', { pending: 'per-wedding' }],
  ['Each guest counted once per day', { confirmed: 'each-guest-once' }],
  ['Everyone is invited to the whole wedding', { invited: 'whole-wedding' }],
  ['Test guests left out', { testGuests: 'skip' }],
  ['New York per-guest lines repaired', { nycPerGuestLines: 'headcount' }],
  ['Room repayments from pending guests', { projectedHousing: 'include-pending' }],
  ['ALL CORRECTIONS (PER_WEDDING_RULES)', PER_WEDDING_RULES],
  ['All corrections + pending room repayments', { ...PER_WEDDING_RULES, projectedHousing: 'include-pending' }],
];
const names = new Map(TABLES.guests.rows.map((row) => [row.id, fullName(row)]));
const listedFor = (guest: GuestFacts, wedding: Wedding) =>
  guest.notionDayIds!.some((id) => found(daysById, id).wedding === wedding);
const guestsWhere = (match: (guest: GuestFacts) => boolean) =>
  input.guests.filter(match).map((guest) => ({ id: guest.id, name: names.get(guest.id) }));
const pendingBy = (guest: GuestFacts, wedding: Wedding, rule: CountingRules['pending']) =>
  listedFor(guest, wedding) && isPending(guest, wedding, eventsById, rule);

const lists = {
  'Pending for France per wedding, but not in Notion': guestsWhere(
    (guest) => pendingBy(guest, 'france', 'per-wedding') && !pendingBy(guest, 'france', 'notion-status')
  ),
  'Pending for France in Notion, but not per wedding': guestsWhere(
    (guest) => !pendingBy(guest, 'france', 'per-wedding') && pendingBy(guest, 'france', 'notion-status')
  ),
  'Pending for New York per wedding, but not in Notion': guestsWhere(
    (guest) => pendingBy(guest, 'nyc', 'per-wedding') && !pendingBy(guest, 'nyc', 'notion-status')
  ),
  'Pending for New York in Notion, but not per wedding': guestsWhere(
    (guest) => !pendingBy(guest, 'nyc', 'per-wedding') && pendingBy(guest, 'nyc', 'notion-status')
  ),
  'Marked Declined by hand, with no reply recorded': guestsWhere(
    (guest) => guest.notionRsvpStatus === 'Declined' && Object.keys(guest.replies).length === 0
  ),
  'Attending a wedding with no reply recorded for it': guestsWhere((guest) =>
    guest.eventIds.some((id) => !guest.replies[found(eventsById, id).wedding])
  ),
  'On a France day without a France invitation': guestsWhere(
    (guest) => listedFor(guest, 'france') && !isInvited(guest, 'france')
  ),
  'Invited to France but on no France day': guestsWhere(
    (guest) => !guest.isTest && isInvited(guest, 'france') && !listedFor(guest, 'france')
  ),
  'On a New York day without a New York invitation': guestsWhere(
    (guest) => listedFor(guest, 'nyc') && !isInvited(guest, 'nyc')
  ),
  'Attending a France core event on a day they are not listed for': guestsWhere((guest) =>
    guest.eventIds.some((id) => {
      const event = found(eventsById, id);
      return event.wedding === 'france' && event.type === 'Core' && !guest.notionDayIds!.includes(event.dayId ?? '');
    })
  ),
};

console.log(`Export of ${manifest.exportedAt}`);
console.log(`Compared ${compared} calculated values. Differences: ${differences.length}.`);
for (const one of differences.slice(0, 40)) {
  // Text can hold a name, so only numbers and flags are printed.
  const safe = (value: unknown) => (typeof value === 'string' || Array.isArray(value) ? '(text)' : value);
  console.log(`  ${one.table} › ${one.column} › ${one.row}: Notion ${safe(one.notion)}, ours ${safe(one.ours)}`);
}
if (uncovered.length > 0) console.log(`Not compared: ${uncovered.join('; ')}`);
const formulasChanged = fingerprint !== FORMULAS_FINGERPRINT;
if (formulasChanged) {
  console.log(`Notion's formulas have changed since this proof was written (${fingerprint}). Compare them with src/lib/budget/.`);
}

for (const { guestId, dayId } of oneSidedDays) {
  console.log(`Notion links guest ${guestId} and day ${dayId} on one side only. Its headcounts use the day's side.`);
}

console.log(`\nNotion's totals: France ${euros(notion.france.overview.projectedCents)} projected, ` +
  `${euros(notion.france.overview.confirmedCents)} confirmed, ${euros(notion.france.overview.estimateCents)} estimated. ` +
  `New York ${dollars(notion.nyc.overview.projectedCents)}.`);
console.log('What each change from Notion would do on its own:');
const effects = SWITCHES.map(([label, change]) => {
  const budget = calculateBudget(input, { ...NOTION_RULES, ...change });
  const money = moneyChange(budget, notion);
  console.log(`  ${label}`);
  console.log(`    France   ${show(money.france, euros)}`);
  if (Object.values(money.nyc).some(Boolean)) console.log(`    New York ${show(money.nyc, dollars)}`);
  return { label, change, money };
});
console.log('\nHeadcounts, adults + children (confirmed / pending / projected / estimated / housed):');
const corrected = calculateBudget(input, PER_WEDDING_RULES);
for (const day of input.days) {
  const line = (budget: Budget) => {
    const counts = found(budget.headcounts.days, day.id);
    const heads = [counts.confirmed, counts.pending, counts.projected, counts.estimated].map(paidHeads);
    return [...heads, counts.housed.confirmed].join(' / ');
  };
  console.log(`  ${day.wedding} ${day.name}: Notion ${line(notion)} · corrected ${line(corrected)}`);
}
console.log('\nGuests behind the differences:');
for (const [label, guests] of Object.entries(lists)) console.log(`  ${guests.length}  ${label}`);

const output = resolve(import.meta.dirname, 'output');
mkdirSync(output, { recursive: true });
const report = join(output, `budget-proof-${manifest.exportedAt.replace(/\D/g, '').slice(0, 12)}.json`);
const lines = (budget: Budget) =>
  Object.fromEntries(
    input.expenses.map((expense) => {
      const line = found(budget[expense.wedding].expenses, expense.id);
      return [`${expense.wedding}: ${expense.name} (${expense.id.slice(-5)})`, VIEWS.map((view) => line[view].cents)];
    })
  );
writeFileSync(
  report,
  JSON.stringify(
    { exportedAt: manifest.exportedAt, compared, differences, uncovered, oneSidedDays, effects, lists, lines: { notion: lines(notion), corrected: lines(corrected) } },
    null,
    2
  ),
  { mode: 0o600 }
);
console.log(`\nDetails, with guest names: ${report}`);
if (differences.length > 0 || uncovered.length > 0 || formulasChanged) process.exitCode = 1;
