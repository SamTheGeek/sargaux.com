/**
 * A small invented Notion export with every table and column the importer
 * knows. Nobody in it is real.
 */
import type { NotionBlock, NotionExport, NotionProp, NotionRow, NotionText } from '../src/lib/import/notion';

export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const words = (value: string): NotionText[] => (value ? [{ type: 'text', plain_text: value }] : []);

type Values = Record<string, unknown>;
/** Column → type, per table. `title` first. */
const SCHEMA: Record<string, Record<string, NotionProp['type']>> = {
  'Guest List': {
    'Name of Guest': 'title', 'First Name': 'rich_text', 'Last Name': 'rich_text', 'Also Known As': 'rich_text',
    'Envelope Names': 'rich_text', Group: 'multi_select', 'Guest Email': 'email', Country: 'select', 'Mailing Address': 'place',
    'Apartment Nº': 'rich_text', Car: 'rich_text', 'Dietary Needs': 'rich_text', '+1': 'checkbox', 'Is Child': 'checkbox',
    'Is Baby': 'checkbox', 'Event Invitations': 'multi_select', 'NYC Invite Sent': 'status', 'France Save the Date Sent': 'status',
    'NYC Thank You Sent': 'checkbox', 'France Thank You Sent': 'checkbox', 'Gift For': 'multi_select', RSVP: 'status',
    'Related Guests': 'relation', 'Days Invited': 'relation', 'RSVP Responses': 'relation', Gifts: 'relation',
    'Events Attending': 'relation', 'Staying Fri Night': 'checkbox', 'Staying Sat Night': 'checkbox', 'Last RSVP': 'date',
    'Seating Chart ': 'relation', 'Est Night Weight': 'formula',
  },
  'RSVP Responses': {
    Response: 'title', Guest: 'relation', Event: 'select', Status: 'select', 'Submitted At': 'date', 'Guests Attending': 'rich_text',
    'Dietary Needs': 'rich_text', Message: 'rich_text', Details: 'rich_text',
  },
  'Event Catalog': {
    'Event Name': 'title', 'Event Name FR': 'rich_text', 'Event Type': 'select', Wedding: 'select', Day: 'relation',
    'Event Date': 'date', Time: 'rich_text', 'Time FR': 'rich_text', 'Start Time': 'rich_text', Duration: 'rich_text',
    Location: 'rich_text', 'Location FR': 'rich_text', Description: 'rich_text', 'Description FR': 'rich_text',
    'Show on Website': 'checkbox', 'Guests Attending': 'relation',
  },
  'Wedding Timeline': {
    Event: 'title', Location: 'select', Date: 'date', Status: 'status', Notes: 'rich_text', 'Guest List': 'relation',
    Events: 'relation', Expenses: 'relation', 'Est Adults (75%)': 'formula', 'Est Children (75%)': 'formula', 'Est Housed': 'formula',
  },
  'Wedding Expenses FRANCE': {
    Name: 'title', Category: 'relation', Vendor: 'relation', 'Wedding Timeline': 'relation', Status: 'status', 'Unit Price': 'number',
    'Contract Qty': 'number', 'Per Guest Price': 'checkbox', 'Adult Only': 'checkbox', 'Child Only': 'checkbox', Exclude: 'checkbox',
    'Pricing Rule': 'select', 'Paid Directly': 'number', 'Due Date': 'date', 'Food Selection': 'multi_select', Notes: 'rich_text',
    'Important Documents': 'files', Overview: 'relation', Amount: 'formula', 'Confirmed Amount': 'formula', 'Est Amount': 'formula',
  },
  'Wedding Expenses NEW YORK': {
    Name: 'title', Category: 'relation', 'Wedding Timeline': 'relation', Status: 'status', 'Unit Price': 'number',
    'Per Guest Price': 'checkbox', 'Adult Only': 'checkbox', 'Child Only': 'checkbox', Exclude: 'checkbox', Notes: 'rich_text',
    Overview: 'relation',
  },
  'Wedding Budget': { Name: 'title', 'France Budget (€)': 'number', 'Wedding Expenses': 'relation' },
  'Budget Overview FRANCE': { Name: 'title', 'Wedding Expenses': 'relation' },
  'Vendors FRANCE': { Name: 'title', Contact: 'rich_text', Notes: 'rich_text', Expenses: 'relation', Payments: 'relation' },
  'Payments FRANCE': { Payment: 'title', Vendor: 'relation', Amount: 'number', Date: 'date', Method: 'select', Notes: 'rich_text' },
  'Wedding Estimate - Margaux & Sam': {
    Name: 'title', Day: 'select', Type: 'select', Status: 'status', 'Total TTC (€)': 'number', 'Total HT (€)': 'number',
    Quantity: 'number', 'Unit Price (€)': 'number', 'Unit Price TTC': 'number', Tips: 'multi_select', 'Food selections': 'multi_select',
    'Final Number Due Date': 'date', 'Files & media': 'files', Notes: 'rich_text',
  },
  'Schedule & Tasks': { Name: 'title', Who: 'multi_select', Done: 'status', Date: 'date', Select: 'select' },
  'Wedding Day Itinerary': {
    Event: 'title', 'Start Time': 'rich_text', Duration: 'rich_text', Location: 'multi_select', "Who's Involved?": 'multi_select',
  },
  'Registry Gifts & Thank-You Notes': {
    'Gift / Item': 'title', 'Record Type': 'select', 'Gift Source': 'select', 'Received Date': 'date', Amount: 'number',
    'Delivery / Cash Status': 'select', 'Registry Item Link': 'url', 'Guest Note': 'rich_text', 'Thank-You Status': 'status',
    'Thank-You Language': 'select', 'Acknowledgement Text': 'select', Notes: 'rich_text', 'Guest List Link': 'relation',
  },
  'Seating Chart': { Name: 'title', 'Guest List ': 'relation' },
  'Venue Comparisons': { Name: 'title', Type: 'multi_select', 'Estimated Cost': 'number' },
  'Wedding Plan Overview': { Name: 'title' },
};

const STAFF =
  'r == "Staff tiers (Friday)", if(g >= 105, 5450, 4650), r == "Staff tiers (Saturday)", if(g >= 165, 4300, if(g >= 140, 3900, 3400)), r == "Staff tiers (Sunday)", 1350 + if(g >= 100, 660, 330), prop("Units")';
const FORMULAS: Record<string, string> = {
  'Est Night Weight': 'if(prop("Is Baby"), 0, if(prop("Country") == "FRANCE", 0.6, 1))',
  'Est Adults (75%)': 'round(prop("Invited") * 0.75)',
  'Est Children (75%)': 'round(prop("Invited") * 0.75)',
  'Est Housed': 'min(if(prop("Event") == "Friday", 92, if(prop("Event") == "Saturday", 120, 0)), round(prop("Weight") * 0.75))',
  Amount: STAFF, 'Confirmed Amount': STAFF, 'Est Amount': STAFF,
};

function toProp(type: NotionProp['type'], value: unknown): NotionProp {
  const option = (name: unknown) => ({ name: String(name) });
  switch (type) {
    case 'title':
      return { type, title: words((value as string) ?? '') };
    case 'rich_text':
      return { type, rich_text: words((value as string) ?? '') };
    case 'select':
      return { type, select: value ? option(value) : null };
    case 'status':
      return { type, status: value ? option(value) : null };
    case 'multi_select':
      return { type, multi_select: ((value as string[]) ?? []).map(option) };
    case 'checkbox':
      return { type, checkbox: value === true };
    case 'number':
      return { type, number: (value as number) ?? null };
    case 'date':
      return { type, date: value ? { start: value as string, end: null } : null };
    case 'email':
      return { type, email: (value as string) ?? null };
    case 'url':
      return { type, url: (value as string) ?? null };
    case 'place':
      return { type, place: (value as { address: string }) ?? null };
    case 'relation':
      return { type, relation: ((value as string[]) ?? []).map((id) => ({ id })) };
    case 'files':
      return { type, files: [] };
    default:
      return { type: 'formula', formula: { type: 'number', number: 0 } };
  }
}

const databaseId = (name: string) => uuid(900_000 + Object.keys(SCHEMA).indexOf(name));

export function row(database: string, id: string, values: Values): NotionRow {
  const unknown = Object.keys(values).filter((column) => !SCHEMA[database][column]);
  if (unknown.length) throw new Error(`No such column: ${unknown.join(', ')}`);
  return {
    object: 'page', id, created_time: new Date(Date.UTC(2026, 0, 1) + Number(id.slice(-3)) * 1000).toISOString(), last_edited_time: '2026-12-01T00:00:00.000Z',
    parent: { type: 'database_id', database_id: databaseId(database) },
    properties: Object.fromEntries(
      Object.entries(SCHEMA[database]).map(([column, type]) => [column, toProp(type, values[column])])
    ),
  };
}

export const G = { ana: uuid(1), ben: uuid(2), cleo: uuid(3), dov: uuid(4), eva: uuid(5) };
export const E = { dinner: uuid(11), dancing: uuid(12), ceremony: uuid(13) };
export const D = { nyc: uuid(21), friday: uuid(22), saturday: uuid(23) };
export const R = { nyc: uuid(31), france: uuid(32) };
export const ROOT = uuid(50);

const link = (rows: [string, Values][], id: string, column: string, target: string) => {
  const values = rows.find(([key]) => key === id)![1];
  values[column] = [...((values[column] as string[]) ?? []), target];
};

export interface FixtureOptions {
  /** Change the rows before they are built. */
  edit?: (tables: Record<string, [string, Values][]>) => void;
  exportedAt?: string;
}

export function sampleExport({ edit, exportedAt = '2026-12-28T12:00:00.000Z' }: FixtureOptions = {}): NotionExport {
  const mail = { 'NYC Invite Sent': 'Received', 'France Save the Date Sent': 'N/A' };
  const tables: Record<string, [string, Values][]> = {
    'Guest List': [
      [G.ana, { ...mail, 'Name of Guest': 'Ana Sample ', 'First Name': 'Ana', 'Last Name': 'Sample ', 'Also Known As': 'Annie\nAna Example', 'Envelope Names': 'Ana & Ben Sample', 'Event Invitations': ['NYC', 'France'], RSVP: 'Attending', 'Mailing Address': { address: '1 Test Street', lat: 1.5 }, 'Staying Fri Night': true }],
      [G.ben, { ...mail, 'Name of Guest': 'Ben Sample', 'First Name': 'Ben', 'Last Name': 'Sample', 'Event Invitations': ['NYC', 'France'], RSVP: 'Partial' }],
      [G.cleo, { ...mail, 'Name of Guest': 'Cleo Sample', 'First Name': 'Cleo', 'Last Name': 'Sample', 'Is Child': true, 'Event Invitations': ['NYC'], RSVP: 'Attending' }],
      [G.dov, { ...mail, 'Name of Guest': 'Dov Placeholder', 'First Name': 'Dov', 'Last Name': 'Placeholder', 'Event Invitations': ['NYC'], RSVP: 'Attending' }],
      [G.eva, { ...mail, 'Name of Guest': 'Eva Nobody', 'First Name': 'Eva', 'Last Name': 'Nobody', 'Event Invitations': ['NYC'], RSVP: 'Declined' }],
    ],
    'RSVP Responses': [
      // Written before attendance was recorded per guest: only names and status.
      [R.nyc, { Response: 'Ana Sample — NYC', Guest: [G.ana, G.ben, G.cleo], Event: 'NYC', Status: 'Partial', 'Submitted At': '2026-09-01T10:00:00.000Z', 'Guests Attending': 'Ana Sample, Cleo Sample', Message: 'Can’t wait', Details: JSON.stringify({ eventsAttending: [E.dinner, E.dancing] }) }],
      [R.france, { Response: 'Ana Sample — France', Guest: [G.ana, G.ben], Event: 'France', Status: 'Attending', 'Submitted At': '2026-12-01T10:00:00.000Z', 'Guests Attending': 'Ana Sample, Ben Sample', Details: JSON.stringify({ accommodation: 'yes', stayingFriday: true, stayingSaturday: false, eventsAttending: [E.ceremony], attendance: [{ guestId: G.ana, attending: true }, { guestId: G.ben, attending: true }] }) }],
    ],
    'Event Catalog': [
      [E.dinner, { 'Event Name': 'Dinner', 'Event Type': 'Core', Wedding: 'New York', Day: [D.nyc], 'Event Date': '2026-10-11', 'Show on Website': true }],
      [E.dancing, { 'Event Name': 'Dancing', 'Event Type': 'Optional', Wedding: 'New York', Day: [D.nyc], 'Event Date': '2026-10-11', 'Show on Website': true }],
      [E.ceremony, { 'Event Name': 'Ceremony', 'Event Name FR': 'Cérémonie', 'Event Type': 'Core', Wedding: 'France', Day: [D.saturday], 'Event Date': '2027-05-29', 'Show on Website': true }],
    ],
    'Wedding Timeline': [
      [D.nyc, { Event: 'NYC', Location: 'NYC', Status: 'Not Started' }],
      [D.friday, { Event: 'Friday', Location: 'France', Date: '2027-05-28', Status: 'In Progress', Notes: 'Dinner at 7' }],
      [D.saturday, { Event: 'Saturday', Location: 'France', Date: '2027-05-29', Status: 'In Progress' }],
    ],
    'Wedding Budget': [[uuid(61), { Name: 'Catering', 'France Budget (€)': 1000.5 }]],
    'Vendors FRANCE': [[uuid(62), { Name: 'Test Caterer', Contact: 'Someone' }]],
    'Wedding Expenses FRANCE': [
      [uuid(63), { Name: 'Friday staff', Category: [uuid(61)], Vendor: [uuid(62)], 'Wedding Timeline': [D.friday], Status: 'Confirmed', 'Unit Price': 4650, 'Contract Qty': 100, 'Pricing Rule': 'Staff tiers (Friday)', Overview: [uuid(66)], Notes: 'Paid late' }],
      [uuid(64), { Name: 'Room repayment', Category: [uuid(61)], 'Wedding Timeline': [D.friday], Status: 'Not started', 'Unit Price': -75, 'Pricing Rule': 'Per housed guest', Overview: [uuid(66)] }],
    ],
    'Wedding Expenses NEW YORK': [[uuid(65), { Name: 'Cake', Category: [uuid(61)], Status: 'Done', 'Unit Price': 99.99 }]],
    'Budget Overview FRANCE': [[uuid(66), { Name: 'Total' }]],
    'Payments FRANCE': [[uuid(67), { Payment: 'Deposit', Vendor: [uuid(62)], Amount: 250, Date: '2026-02-05', Method: 'Card' }]],
    'Wedding Estimate - Margaux & Sam': [[uuid(68), { Name: 'Old quote', Day: 'Day 1 - Friday', Status: 'Done', Quantity: 3, 'Total TTC (€)': 12.5, Tips: ['Pay in cash'] }]],
    'Schedule & Tasks': [[uuid(69), { Name: 'Book something', Who: ['Bride'], Done: 'Done', Date: '2026-03-01', Select: 'France' }]],
    'Wedding Day Itinerary': [[uuid(70), { Event: 'Lunch', 'Start Time': '1:00PM', Location: ['Ceremony'] }]],
    'Registry Gifts & Thank-You Notes': [[uuid(71), { 'Gift / Item': 'Vase', Amount: 40, 'Thank-You Status': 'Not started', 'Guest List Link': [G.ana, G.dov] }]],
    'Seating Chart': [[uuid(72), { Name: 'Table 1', 'Guest List ': [G.dov] }]],
    'Venue Comparisons': [[uuid(73), { Name: 'Barn', Type: ['Reception'], 'Estimated Cost': 500 }]],
    'Wedding Plan Overview': [[uuid(74), { Name: 'Music' }]],
  };
  const guests = tables['Guest List'];
  // A star: Ben and Cleo are linked to Ana, not to each other.
  for (const other of [G.ben, G.cleo]) {
    link(guests, G.ana, 'Related Guests', other);
    link(guests, other, 'Related Guests', G.ana);
  }
  for (const [guest, events] of [[G.ana, [E.dinner, E.dancing, E.ceremony]], [G.ben, [E.ceremony]], [G.cleo, [E.dinner, E.dancing]], [G.dov, [E.dinner]]] as const) {
    for (const event of events) link(guests, guest, 'Events Attending', event);
  }
  for (const guest of [G.ana, G.ben]) for (const day of [D.friday, D.saturday]) link(guests, guest, 'Days Invited', day);
  edit?.(tables);

  // The other end of every link, as Notion keeps it.
  const back = (from: string, column: string, to: string, mirror: string) => {
    for (const [id, values] of tables[from]) {
      for (const target of (values[column] as string[]) ?? []) {
        if (tables[to].some(([key]) => key === target)) link(tables[to], target, mirror, id);
      }
    }
  };
  back('RSVP Responses', 'Guest', 'Guest List', 'RSVP Responses');
  back('Guest List', 'Events Attending', 'Event Catalog', 'Guests Attending');
  back('Guest List', 'Days Invited', 'Wedding Timeline', 'Guest List');
  back('Event Catalog', 'Day', 'Wedding Timeline', 'Events');
  back('Wedding Expenses FRANCE', 'Wedding Timeline', 'Wedding Timeline', 'Expenses');
  back('Wedding Expenses FRANCE', 'Category', 'Wedding Budget', 'Wedding Expenses');
  back('Wedding Expenses FRANCE', 'Vendor', 'Vendors FRANCE', 'Expenses');
  back('Payments FRANCE', 'Vendor', 'Vendors FRANCE', 'Payments');
  back('Registry Gifts & Thank-You Notes', 'Guest List Link', 'Guest List', 'Gifts');
  back('Seating Chart', 'Guest List ', 'Guest List', 'Seating Chart ');

  const data: NotionExport = { exportedAt, databases: {}, pages: {}, files: [], problems: [] };
  for (const [name, columns] of Object.entries(SCHEMA)) {
    const rows = tables[name].map(([id, values]) => row(name, id, values));
    data.databases[name] = {
      schema: {
        id: databaseId(name), title: words(name),
        properties: Object.fromEntries(
          Object.entries(columns).map(([column, type]) => [
            column, type === 'formula' ? { type, formula: { expression: FORMULAS[column] } } : { type },
          ])
        ),
      },
      rows,
    };
    for (const page of rows) data.pages[page.id] = { page, blocks: [] };
  }
  const paragraph = (id: number, text: string): NotionBlock => ({ id: uuid(id), type: 'paragraph', paragraph: { rich_text: words(text) } });
  data.pages[G.dov].blocks = [paragraph(101, 'Prefers a quiet table')];
  data.pages[ROOT] = {
    page: {
      object: 'page', id: ROOT, created_time: '2026-01-01T00:00:00.000Z', last_edited_time: '2026-01-01T00:00:00.000Z',
      parent: { type: 'workspace' }, properties: { title: { type: 'title', title: words('Everything') } },
    },
    blocks: ['Wedding Plan Overview', 'Venue Comparisons'].map((name) => ({
      id: databaseId(name), type: 'child_database', child_database: { title: name },
    })),
  };
  data.pages[uuid(74)].blocks = [paragraph(102, 'First dance to be chosen')];
  return data;
}
