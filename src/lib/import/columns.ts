/**
 * What happens to every column of every Notion table. The import stops if the
 * export has a table or column that isn't listed here, so nothing added in
 * Notion later can be left behind unnoticed.
 *
 * - `stored`      copied into Postgres
 * - `calculated`  a formula or rollup; Postgres works it out from the facts
 * - `mirror`      the other end of a link, or a fact the RSVPs already hold.
 *                 Not copied, but the verification compares it.
 * - `dropped`     left behind on purpose; see `DROPPED`
 */
import type { NotionExport } from './notion';

type Use = 'stored' | 'calculated' | 'mirror' | 'dropped';
const columns = (stored: string[], mirror: string[] = [], dropped: string[] = []): Record<string, Use> =>
  Object.fromEntries([
    ...stored.map((name) => [name, 'stored']), ...mirror.map((name) => [name, 'mirror']), ...dropped.map((name) => [name, 'dropped']),
  ]);

/** Why the `dropped` columns are left behind. Shown in the report. */
export const DROPPED = {
  'Guest List › Days Invited': 'everyone invited to a wedding is invited to all of its days',
  'Wedding Timeline › Guest List': 'it is the other end of Days Invited',
  'Schedule & Tasks': 'Sam and Margaux no longer use the task list',
  'Wedding Day Itinerary': 'the Itinerary page replaced it',
  'Wedding Estimate - Margaux & Sam': 'the budget replaced it',
  'Seating Chart': 'its tables are empty, and seating will be built later',
  'Planning pages': 'they stay readable in Notion without a paid plan',
  'Wedding Plan Overview': 'its rows are planning pages',
  'Venue Comparisons': 'its rows are planning pages',
};

/** Tables left behind whole. Sam decided on 2026-12-29. */
export const UNUSED_TABLES = ['Schedule & Tasks', 'Wedding Day Itinerary', 'Wedding Estimate - Margaux & Sam', 'Seating Chart', 'Wedding Plan Overview', 'Venue Comparisons'];

export const TABLES: Record<string, Record<string, Use>> = {
  'Guest List': columns(
    [
      'Name of Guest', 'First Name', 'Last Name', 'Also Known As', 'Envelope Names', 'Group', 'Guest Email', 'Country',
      'Mailing Address', 'Apartment Nº', 'Car', 'Dietary Needs', '+1', 'Is Child', 'Is Baby', 'Event Invitations',
      'NYC Invite Sent', 'France Save the Date Sent', 'NYC Thank You Sent', 'France Thank You Sent', 'Gift For', 'RSVP',
      'Related Guests',
    ],
    ['RSVP Responses', 'Gifts', 'Events Attending', 'Staying Fri Night', 'Staying Sat Night', 'Last RSVP'],
    ['Days Invited', 'Seating Chart']
  ),
  'RSVP Responses': columns([
    'Response', 'Guest', 'Event', 'Status', 'Submitted At', 'Guests Attending', 'Dietary Needs', 'Message', 'Details',
  ]),
  'Event Catalog': columns(
    [
      'Event Name', 'Event Name FR', 'Event Type', 'Wedding', 'Day', 'Event Date', 'Time', 'Time FR', 'Start Time',
      'Duration', 'Location', 'Location FR', 'Description', 'Description FR', 'Show on Website',
    ],
    ['Guests Attending']
  ),
  'Wedding Timeline': columns(['Event', 'Location', 'Date', 'Status', 'Notes'], ['Events', 'Expenses'], ['Guest List']),
  'Wedding Expenses FRANCE': columns(
    [
      'Name', 'Category', 'Vendor', 'Wedding Timeline', 'Status', 'Unit Price', 'Contract Qty', 'Per Guest Price',
      'Adult Only', 'Child Only', 'Exclude', 'Pricing Rule', 'Paid Directly', 'Due Date', 'Food Selection', 'Notes',
      'Important Documents',
    ],
    ['Overview']
  ),
  'Wedding Expenses NEW YORK': columns(
    ['Name', 'Category', 'Wedding Timeline', 'Status', 'Unit Price', 'Per Guest Price', 'Adult Only', 'Child Only', 'Exclude', 'Notes'],
    ['Overview']
  ),
  'Wedding Budget': columns(['Name', 'France Budget (€)'], ['Wedding Expenses']),
  // Two rows of totals. They hold no facts of their own.
  'Budget Overview FRANCE': columns([], ['Name', 'Wedding Expenses']),
  'Vendors FRANCE': columns(['Name', 'Contact', 'Notes'], ['Expenses', 'Payments']),
  'Payments FRANCE': columns(['Payment', 'Vendor', 'Amount', 'Date', 'Method', 'Notes']),
  'Wedding Estimate - Margaux & Sam': columns([], [], [
    'Name', 'Day', 'Type', 'Status', 'Total TTC (€)', 'Total HT (€)', 'Quantity', 'Unit Price (€)', 'Unit Price TTC',
    'Tips', 'Food selections', 'Final Number Due Date', 'Files & media', 'Notes',
  ]),
  'Schedule & Tasks': columns([], [], ['Name', 'Who', 'Done', 'Date', 'Select']),
  'Wedding Day Itinerary': columns([], [], ['Event', 'Start Time', 'Duration', 'Location', "Who's Involved?"]),
  'Registry Gifts & Thank-You Notes': columns([
    'Gift / Item', 'Record Type', 'Gift Source', 'Received Date', 'Amount', 'Delivery / Cash Status', 'Registry Item Link',
    'Guest Note', 'Thank-You Status', 'Thank-You Language', 'Acknowledgement Text', 'Notes', 'Guest List Link',
  ]),
  'Seating Chart': columns([], [], ['Name', 'Guest List']),
  'Venue Comparisons': columns(['Name', 'Type', 'Estimated Cost']),
  'Wedding Plan Overview': columns(['Name']),
};

/** Everything that would be left behind. Empty means the whole export is accounted for. */
export function unmappedColumns(data: NotionExport): string[] {
  const found: string[] = [];
  for (const [name, { schema }] of Object.entries(data.databases)) {
    const known = TABLES[name];
    if (!known) {
      found.push(`Table "${name}" is not imported.`);
      continue;
    }
    for (const [column, { type }] of Object.entries(schema.properties)) {
      const calculated = type === 'formula' || type === 'rollup';
      if (!calculated && !known[column.trim()]) found.push(`Column "${column}" of "${name}" is not imported.`);
    }
    for (const column of Object.keys(known)) {
      if (!Object.keys(schema.properties).some((key) => key.trim() === column)) {
        found.push(`Column "${column}" of "${name}" is missing from the export.`);
      }
    }
  }
  for (const name of Object.keys(TABLES)) {
    if (!data.databases[name]) found.push(`Table "${name}" is missing from the export.`);
  }
  return found;
}
