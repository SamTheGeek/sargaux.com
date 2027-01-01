/**
 * How each editable table looks in the admin area: labels, inputs and what a row
 * is called. `store/records.ts` decides what may be changed; a unit test keeps
 * the two lists of columns the same.
 *
 * Seating has its own project, so its two tables have no screen here yet.
 */
import { TEXT_BY_KEY } from '../../content/text-names';
import { COUNTRIES, MAIL_STATUSES, PRICING_RULES } from '../../db/schema';
import type { EditableTable } from '../store/contract';

export type ScreenTable = Exclude<EditableTable, 'seatingTables' | 'seats'>;

export interface Option {
  value: string;
  label: string;
}

export interface Field {
  name: string;
  label: string;
  /**
   * `lines` is a list, one per line. `tags` is a list picked from the values
   * already in use. `ref` is a row of another table. `owner` stands for a file
   * entry's two owner columns. `flags` is one choice between yes/no columns, named by its options.
   */
  kind: 'text' | 'long' | 'lines' | 'tags' | 'number' | 'money' | 'date' | 'bool' | 'choice' | 'flags' | 'ref' | 'owner' | 'url' | 'email';
  required?: true;
  /** Shown only when adding a row. */
  createOnly?: true;
  options?: readonly Option[];
  /** Offer the values other rows already use. */
  suggest?: true;
  /** Filled in when adding a row. */
  initial?: string;
  refers?: ScreenTable;
  help?: string;
}

export interface Screen {
  /** Plural, for headings and links. */
  title: string;
  /** Singular, lower case. */
  one: string;
  /** Where the list is. */
  path: string;
  intro?: string;
  fields: Field[];
  canCreate?: false;
  canRemove?: false;
  /** File entries can be attached to these. */
  files?: true;
}

const same = (values: readonly string[]): Option[] => values.map((value) => ({ value, label: value }));
export const WEDDING_LABEL = { nyc: 'New York', france: 'France' } as const;
export const WEDDING_OPTIONS: Option[] = [
  { value: 'nyc', label: WEDDING_LABEL.nyc },
  { value: 'france', label: WEDDING_LABEL.france },
];

const notes: Field = { name: 'notes', label: 'Notes', kind: 'long', help: 'Only you two see these.' };
const wedding: Field = { name: 'wedding', label: 'Wedding', kind: 'choice', required: true, options: WEDDING_OPTIONS };
const order: Field = { name: 'sortOrder', label: 'Position in lists', kind: 'number', help: 'Lower numbers come first.' };
const name: Field = { name: 'name', label: 'Name', kind: 'text', required: true };
const NAME_HELP = 'Changing this affects how they log in.';

export const SCREENS: Record<ScreenTable, Screen> = {
  guests: {
    title: 'Guests',
    one: 'guest',
    path: '/admin/guests',
    fields: [
      { name: 'firstName', label: 'First name', kind: 'text', required: true, help: NAME_HELP },
      { name: 'lastName', label: 'Last name', kind: 'text', help: NAME_HELP },
      {
        name: 'householdId', label: 'Household', kind: 'ref', refers: 'households', createOnly: true,
        help: 'Leave empty to give them their own.',
      },
      { name: 'invitedNyc', label: 'Invited to New York', kind: 'bool', createOnly: true },
      { name: 'invitedFrance', label: 'Invited to France', kind: 'bool', createOnly: true },
      { name: 'email', label: 'Email', kind: 'email' },
      { name: 'groups', label: 'Groups', kind: 'tags' },
      { name: 'dietary', label: 'Dietary needs', kind: 'long', help: 'A new RSVP on the website replaces this.' },
      {
        name: 'kindOfGuest', label: 'Kind of guest', kind: 'flags',
        options: [
          { value: 'isPlusOne', label: 'Plus-one' },
          { value: 'isChild', label: 'Child' },
          { value: 'isBaby', label: 'Baby' },
          { value: 'isStaff', label: 'Working the wedding' },
        ],
        help: 'Babies aren’t counted for meals, beds or the budget. Someone working the wedding can log in, but is never counted or sent an invitation.',
      },
      { name: 'invitationTitle', label: 'Name on the invitation', kind: 'text', help: NAME_HELP },
      { name: 'aka', label: 'Also known as', kind: 'lines', help: 'One name per line. They can log in with any of these.' },
      { name: 'country', label: 'Country', kind: 'choice', options: same(COUNTRIES), help: 'Decides their language and which registry they see, not where their post goes.' },
      { name: 'mailStatusNyc', label: 'New York invitation', kind: 'choice', required: true, initial: 'N/A', options: same(MAIL_STATUSES) },
      { name: 'mailStatusFrance', label: 'France save the date', kind: 'choice', required: true, initial: 'N/A', options: same(MAIL_STATUSES) },
      { name: 'thankYouSentNyc', label: 'New York thank-you sent', kind: 'bool' },
      { name: 'thankYouSentFrance', label: 'France thank-you sent', kind: 'bool' },
      { name: 'roomPaid', label: 'Paid us for their France room (€)', kind: 'money', help: 'Leave empty if they haven’t.' },
      { name: 'roomPaidOn', label: 'Paid for their room on', kind: 'date' },
      { name: 'giftFor', label: 'Their gift was for', kind: 'tags', options: WEDDING_OPTIONS },
      { name: 'car', label: 'Car', kind: 'text' },
      notes,
    ],
  },
  households: {
    title: 'Households',
    one: 'household',
    path: '/admin/households',
    fields: [
      { name: 'label', label: 'Label', kind: 'text', help: 'For these screens only. Guests never see it.' },
      {
        name: 'envelopeNames', label: 'Envelope lines', kind: 'lines',
        help: 'One per line. The first goes on new envelopes. The others were printed before: keep them, because people log in with them.',
      },
      { name: 'mailingAddress', label: 'Mailing address', kind: 'long', help: 'End with the country.' },
      { name: 'apartment', label: 'Apartment', kind: 'text' },
      notes,
    ],
  },
  events: {
    title: 'Events',
    one: 'event',
    path: '/admin/events',
    files: true,
    fields: [
      { ...wedding, createOnly: true },
      name,
      {
        name: 'showOnWebsite', label: 'Show on the website', kind: 'bool',
        help: 'Turning this off cancels the event: it leaves the RSVP forms, emails and every calendar. Turning it back on restores it.',
      },
      { name: 'type', label: 'Type', kind: 'choice', required: true, initial: 'Core', options: same(['Core', 'Optional']), help: 'Everyone coming is expected at core events. Optional ones are chosen one by one.' },
      { name: 'dayId', label: 'Day', kind: 'ref', refers: 'days' },
      { name: 'date', label: 'Date', kind: 'date' },
      { name: 'time', label: 'Time shown to guests', kind: 'text' },
      { name: 'startTime', label: 'Start time for calendars', kind: 'text', help: 'Such as 6:00 PM. Local time.' },
      { name: 'duration', label: 'Length for calendars', kind: 'text', help: 'Such as 3h or 2h30m.' },
      { name: 'location', label: 'Location', kind: 'text' },
      { name: 'description', label: 'Description', kind: 'long' },
      { name: 'nameFr', label: 'Name in French', kind: 'text' },
      { name: 'timeFr', label: 'Time in French', kind: 'text' },
      { name: 'locationFr', label: 'Location in French', kind: 'text' },
      { name: 'descriptionFr', label: 'Description in French', kind: 'long' },
      notes,
    ],
  },
  days: {
    title: 'Days',
    one: 'day',
    path: '/admin/data/days',
    intro: 'The budget counts guests per day. Everyone invited to a wedding is invited to all of its days.',
    fields: [
      wedding,
      name,
      { name: 'date', label: 'Date', kind: 'date' },
      { name: 'bedCap', label: 'Beds on site that night', kind: 'number', help: 'Leave empty if nobody stays.' },
      { name: 'status', label: 'Planning status', kind: 'text', suggest: true },
      order,
      notes,
    ],
  },
  budgetCategories: {
    title: 'Budget categories',
    one: 'category',
    path: '/admin/data/budgetCategories',
    fields: [name, { name: 'franceBudget', label: 'France budget (€)', kind: 'money' }, order, notes],
  },
  expenses: {
    title: 'Expenses',
    one: 'expense',
    path: '/admin/data/expenses',
    files: true,
    fields: [
      wedding,
      name,
      { name: 'categoryId', label: 'Category', kind: 'ref', refers: 'budgetCategories' },
      { name: 'vendorId', label: 'Vendor', kind: 'ref', refers: 'vendors', help: 'Must be a vendor for the same wedding.' },
      { name: 'dayId', label: 'Day', kind: 'ref', refers: 'days', help: 'Needed for any price that depends on the number of guests.' },
      { name: 'status', label: 'Status', kind: 'text', required: true, suggest: true, initial: 'Not started' },
      { name: 'unitPrice', label: 'Price, or price per guest', kind: 'money', help: 'Euros for France, dollars for New York. Negative for a discount or repayment.' },
      { name: 'perGuestPrice', label: 'Price is per guest', kind: 'bool' },
      { name: 'contractQty', label: 'Contract minimum', kind: 'money', help: 'Guests paid for even if fewer come.' },
      { name: 'adultOnly', label: 'Adults only', kind: 'bool' },
      { name: 'childOnly', label: 'Children only', kind: 'bool' },
      { name: 'pricingRule', label: 'Pricing rule', kind: 'choice', options: same(PRICING_RULES), help: 'Staff tiers use the price tiers table instead of the price above, and “Per housed guest” uses the price under Housing.' },
      { name: 'excluded', label: 'Leave out of the totals', kind: 'bool' },
      { name: 'paidDirectly', label: 'Paid directly', kind: 'money', help: 'Only what isn’t already recorded as a payment to the vendor.' },
      { name: 'dueDate', label: 'Due date', kind: 'date' },
      { name: 'foodSelections', label: 'Food selections', kind: 'lines', help: 'One per line.' },
      notes,
    ],
  },
  vendors: {
    title: 'Vendors',
    one: 'vendor',
    path: '/admin/data/vendors',
    files: true,
    fields: [wedding, name, { name: 'contact', label: 'Contact', kind: 'long' }, notes],
  },
  payments: {
    title: 'Payments',
    one: 'payment',
    path: '/admin/data/payments',
    intro: 'Each payment is in its vendor’s currency and shared across that vendor’s expenses.',
    files: true,
    fields: [
      { name: 'vendorId', label: 'Vendor', kind: 'ref', refers: 'vendors', required: true },
      { name: 'title', label: 'What it was for', kind: 'text', required: true },
      { name: 'amount', label: 'Amount', kind: 'money', required: true, help: 'Euros for France, dollars for New York.' },
      { name: 'paidOn', label: 'Paid on', kind: 'date' },
      { name: 'method', label: 'Method', kind: 'text', suggest: true },
      notes,
    ],
  },
  priceTiers: {
    title: 'Price tiers',
    one: 'price tier',
    path: '/admin/data/priceTiers',
    intro: 'Staff costs by number of guests. The highest tier not above the guest count applies.',
    fields: [
      { name: 'rule', label: 'Pricing rule', kind: 'choice', required: true, options: same(PRICING_RULES) },
      { name: 'minGuests', label: 'From this many guests', kind: 'number', required: true },
      { name: 'amount', label: 'Amount (€)', kind: 'money', required: true },
      notes,
    ],
  },
  budgetAssumptions: {
    title: 'Assumptions',
    one: 'assumption',
    path: '/admin/data/budgetAssumptions',
    intro: 'The numbers behind the estimate. Turnout is a share: 0.75 means 75%. Nights are out of two.',
    canCreate: false,
    canRemove: false,
    fields: [
      { name: 'label', label: 'What it means', kind: 'text', required: true },
      { name: 'value', label: 'Value', kind: 'number', required: true },
      notes,
    ],
  },
  siteText: {
    title: 'Site text',
    one: 'text',
    path: '/admin/text',
    canCreate: false,
    canRemove: false,
    fields: [
      { name: 'en', label: 'English', kind: 'long', required: true },
      { name: 'fr', label: 'French', kind: 'long' },
      {
        name: 'frenchStatus', label: 'The French is', kind: 'choice', required: true,
        options: [
          { value: 'ready', label: 'Ready' },
          { value: 'check', label: 'To check' },
          { value: 'needed', label: 'Not written yet (guests see the English)' },
        ],
      },
      notes,
    ],
  },
  planningPages: {
    title: 'Planning pages',
    one: 'page',
    path: '/admin/planning',
    files: true,
    fields: [
      { name: 'title', label: 'Title', kind: 'text', required: true },
      { name: 'parentId', label: 'Inside', kind: 'ref', refers: 'planningPages' },
      { name: 'body', label: 'Text', kind: 'long', help: 'Markdown: # heading, - list, **bold**, [link](https://…).' },
      order,
      notes,
    ],
  },
  fileLinks: {
    title: 'Files',
    one: 'file entry',
    path: '/admin/files',
    intro: 'Files stay in the shared Wedding Docs folder on iCloud Drive. This only records where each one is.',
    fields: [
      { name: 'owner', label: 'Belongs to', kind: 'owner', required: true },
      name,
      { name: 'path', label: 'Path inside Wedding Docs', kind: 'text', help: 'Such as 1. New York Event/Menu/menu.pdf' },
      { name: 'url', label: 'iCloud link', kind: 'url', help: 'Optional. Share with named people, never “anyone with the link”.' },
      notes,
    ],
  },
  gifts: {
    title: 'Gifts',
    one: 'gift',
    path: '/admin/gifts',
    files: true,
    fields: [
      name,
      { name: 'recordType', label: 'Kind of entry', kind: 'text', suggest: true },
      { name: 'source', label: 'Bought from', kind: 'text', suggest: true },
      { name: 'receivedDate', label: 'Received', kind: 'date' },
      { name: 'amount', label: 'Amount', kind: 'money' },
      { name: 'deliveryStatus', label: 'Delivery', kind: 'text', suggest: true },
      { name: 'itemUrl', label: 'Link to the item', kind: 'url' },
      { name: 'guestNote', label: 'What they wrote', kind: 'long' },
      { name: 'acknowledgement', label: 'Acknowledged', kind: 'text', suggest: true },
      { name: 'thankYouStatus', label: 'Thank-you note', kind: 'text', suggest: true },
      { name: 'thankYouLanguage', label: 'Language of the note', kind: 'text', suggest: true },
      notes,
    ],
  },
};

export const isScreenTable = (value: unknown): value is ScreenTable =>
  typeof value === 'string' && Object.hasOwn(SCREENS, value);

/** These have fuller pages of their own; the rest use `/admin/data/…`. */
const OWN_EDITOR: Partial<Record<ScreenTable, true>> = { guests: true, households: true, events: true, planningPages: true, siteText: true };

export const editPath = (table: ScreenTable, id: string): string =>
  `${OWN_EDITOR[table] ? SCREENS[table].path : `/admin/data/${table}`}/${encodeURIComponent(id)}`;

/** What a text is called, page first, such as "France › FAQ, Wi-Fi: answer". */
export function textTitle(key: string): string {
  const entry = TEXT_BY_KEY.get(key);
  return entry ? `${entry.page}, ${entry.name}` : 'A text the site no longer uses';
}

/** The columns a field stands for. */
export const columnsOf = (field: Field): string[] =>
  field.kind === 'owner' ? ['ownerTable', 'ownerId'] : field.kind === 'flags' ? field.options!.map((option) => option.value) : [field.name];

export function fieldLabel(table: ScreenTable, column: string): string | undefined {
  const field = SCREENS[table].fields.find((one) => columnsOf(one).includes(column));
  return field?.kind === 'flags' ? field.options!.find((option) => option.value === column)!.label : field?.label;
}
