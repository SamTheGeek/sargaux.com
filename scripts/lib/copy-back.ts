/**
 * Works out, then applies, what must change in Notion so it matches Postgres
 * for the guests, RSVPs and events changed since a given time.
 *
 * `planCopyBack` only reads. It compares with what Notion holds now, so running
 * it again after a finished copy plans nothing, and a copy that stopped halfway
 * carries on where it left off.
 *
 * How the two models meet:
 * - **Households** become complete `Related Guests` links: every member lists
 *   every other, so the site's closure over the links is exactly the household.
 * - **A household has one response page per wedding.** The old site shows only the
 *   newest page that names anyone in the household, so answers spread over two
 *   would show someone who said yes as not coming, and the next save would
 *   decline them. The page holds everyone's own answer, with the text of the
 *   newest reply. After a split each side gets its own page.
 * - **Resets, withdrawn invitations and removed guests** drop off the response
 *   page, which is how Notion says "not replied". A page with nobody left on it
 *   goes to Notion's trash.
 */
import { gte } from 'drizzle-orm';
import type { Database } from '../../src/db/client';
import * as schema from '../../src/db/schema';
import { savedAt } from '../../src/lib/store/snapshot';
import type { NotionApi, NotionPage, NotionProperties } from './notion-api';
import { read, same, write, type Kind, type Place, type Value } from './notion-values';

type Wedding = 'nyc' | 'france';
type Guest = typeof schema.guests.$inferSelect;
type Household = typeof schema.households.$inferSelect;
type EventRow = typeof schema.events.$inferSelect;
type Day = typeof schema.days.$inferSelect;
type Submission = typeof schema.rsvpSubmissions.$inferSelect;

const WEDDINGS: Wedding[] = ['nyc', 'france'];
const RESPONSE_LABEL = { nyc: 'NYC', france: 'France' } as const;
const EVENT_LABEL = { nyc: 'New York', france: 'France' } as const;
const REPLIED = ['Attending', 'Declined', 'Partial'];

/** The Notion page made for each row that was created in Postgres. */
export interface IdMap {
  days: Record<string, string>;
  events: Record<string, string>;
  guests: Record<string, string>;
  /** Keyed `householdId:submissionId`. */
  responses: Record<string, string>;
}
export const emptyIdMap = (): IdMap => ({ days: {}, events: {}, guests: {}, responses: {} });
export type CopiedTable = keyof IdMap;

export interface NotionDatabases {
  guests: string;
  events: string;
  responses: string;
}

export interface Change {
  table: CopiedTable;
  action: 'create' | 'update' | 'trash';
  key: string;
  /** Missing for a page that doesn't exist yet. */
  pageId?: string;
  label: string;
  fields: { property: string; before: unknown; after: Value }[];
}

export interface Plan {
  changes: Change[];
  /** Pages found by name for rows with no recorded page, from a copy that was cut off. */
  adopted: { table: CopiedTable; key: string; pageId: string; label: string }[];
  warnings: string[];
  /** Anything here stops `--write`. */
  problems: string[];
  daysDatabase: string;
}

type Fields = Record<string, Value>;
const text = (value: string | null): Value => ({ kind: 'text', value: value ?? '' });

// ── Columns ─────────────────────────────────────────────────────────────────
// tests/copy-back-unit.spec.ts fails when a column of these tables is neither
// read by a mapping below nor listed in SKIPPED_COLUMNS.

interface FieldRule<Row> {
  from: (keyof Row & string)[];
  value: (row: Row) => Value;
}

export const DAY_FIELDS: Record<string, FieldRule<Day>> = {
  Event: { from: ['name'], value: (day) => ({ kind: 'title', value: day.name }) },
  Location: { from: ['wedding'], value: (day) => ({ kind: 'select', value: RESPONSE_LABEL[day.wedding] }) },
  Date: { from: ['date'], value: (day) => ({ kind: 'day', value: day.date ?? '' }) },
  Status: { from: ['status'], value: (day) => ({ kind: 'status', value: day.status || 'Not Started' }) },
};

/** `Day` is a link, so it is added in `planCopyBack`. */
export const EVENT_FIELDS: Record<string, FieldRule<EventRow>> = {
  'Event Name': { from: ['name'], value: (event) => ({ kind: 'title', value: event.name }) },
  Wedding: { from: ['wedding'], value: (event) => ({ kind: 'select', value: EVENT_LABEL[event.wedding] }) },
  'Event Type': { from: ['type'], value: (event) => ({ kind: 'select', value: event.type }) },
  'Event Date': { from: ['date'], value: (event) => ({ kind: 'day', value: event.date ?? '' }) },
  Time: { from: ['time'], value: (event) => text(event.time) },
  'Start Time': { from: ['startTime'], value: (event) => text(event.startTime) },
  Duration: { from: ['duration'], value: (event) => text(event.duration) },
  Location: { from: ['location'], value: (event) => text(event.location) },
  Description: { from: ['description'], value: (event) => text(event.description) },
  'Event Name FR': { from: ['nameFr'], value: (event) => text(event.nameFr) },
  'Time FR': { from: ['timeFr'], value: (event) => text(event.timeFr) },
  'Location FR': { from: ['locationFr'], value: (event) => text(event.locationFr) },
  'Description FR': { from: ['descriptionFr'], value: (event) => text(event.descriptionFr) },
  // Hiding is how Notion cancels an event; its page must survive.
  'Show on Website': {
    from: ['showOnWebsite', 'removedAt'],
    value: (event) => ({ kind: 'checkbox', value: event.showOnWebsite && !event.removedAt }),
  },
};

const isInvited = (guest: Guest, wedding: Wedding) =>
  wedding === 'nyc'
    ? guest.invitedNyc && !guest.disabledNycAt && !guest.removedAt
    : guest.invitedFrance && !guest.disabledFranceAt && !guest.removedAt;

const isWithdrawn = (guest: Guest, wedding: Wedding) =>
  Boolean(guest.removedAt || (wedding === 'nyc' ? guest.disabledNycAt : guest.disabledFranceAt));

/** The stored map pin only fits the stored address; a corrected address keeps it until someone fixes the pin. */
const pinMatches = (home: Household) => {
  const pin = home.mailingPlace as Partial<Place> | null;
  return typeof pin?.lat === 'number' && [pin.address, pin.name].includes(home.mailingAddress ?? '');
};

function mailingPlace(home: Household): Place | null {
  if (!home.mailingAddress) return null;
  const pin = home.mailingPlace as Place | null;
  if (pin && pinMatches(home)) return pin;
  return { lat: pin?.lat ?? 0, lon: pin?.lon ?? 0, address: home.mailingAddress };
}

/** Notion has no household rows, so each of these is written to everyone in the household. */
export const HOUSEHOLD_FIELDS: Record<string, FieldRule<Household>> = {
  'Envelope Names': { from: ['envelopeNames'], value: (home) => ({ kind: 'lines', value: home.envelopeNames.join('\n') }) },
  'Mailing Address': {
    from: ['mailingAddress', 'mailingPlace'],
    value: (home) => ({ kind: 'place', value: mailingPlace(home) }),
  },
  'Apartment Nº': { from: ['apartment'], value: (home) => text(home.apartment) },
};

/** `Related Guests` and the reply fields need other rows, so `planCopyBack` adds them. */
export const GUEST_FIELDS: Record<string, FieldRule<Guest>> = {
  'First Name': { from: ['firstName'], value: (guest) => text(guest.firstName) },
  'Last Name': { from: ['lastName'], value: (guest) => text(guest.lastName) },
  'Name of Guest': { from: ['invitationTitle'], value: (guest) => ({ kind: 'title', value: guest.invitationTitle }) },
  'Also Known As': { from: ['aka'], value: (guest) => ({ kind: 'lines', value: guest.aka.join('\n') }) },
  Group: { from: ['groups'], value: (guest) => ({ kind: 'multi', value: guest.groups }) },
  'Guest Email': { from: ['email'], value: (guest) => ({ kind: 'email', value: guest.email ?? '' }) },
  Country: { from: ['country'], value: (guest) => ({ kind: 'select', value: guest.country ?? '' }) },
  Car: { from: ['car'], value: (guest) => text(guest.car) },
  'Dietary Needs': { from: ['dietary'], value: (guest) => text(guest.dietary) },
  '+1': { from: ['isPlusOne'], value: (guest) => ({ kind: 'checkbox', value: guest.isPlusOne }) },
  'Is Child': { from: ['isChild'], value: (guest) => ({ kind: 'checkbox', value: guest.isChild }) },
  'Is Baby': { from: ['isBaby'], value: (guest) => ({ kind: 'checkbox', value: guest.isBaby }) },
  // Always written, even when empty: the old site reads a missing value as
  // "invited according to country", and an empty one as "not invited".
  'Event Invitations': {
    from: ['invitedNyc', 'invitedFrance', 'disabledNycAt', 'disabledFranceAt', 'removedAt'],
    value: (guest) => ({
      kind: 'multi',
      value: WEDDINGS.filter((wedding) => isInvited(guest, wedding)).map((wedding) => RESPONSE_LABEL[wedding]),
    }),
  },
  'NYC Invite Sent': { from: ['mailStatusNyc'], value: (guest) => ({ kind: 'status', value: guest.mailStatusNyc }) },
  'France Save the Date Sent': {
    from: ['mailStatusFrance'],
    value: (guest) => ({ kind: 'status', value: guest.mailStatusFrance }),
  },
  'NYC Thank You Sent': { from: ['thankYouSentNyc'], value: (guest) => ({ kind: 'checkbox', value: guest.thankYouSentNyc }) },
  'France Thank You Sent': {
    from: ['thankYouSentFrance'],
    value: (guest) => ({ kind: 'checkbox', value: guest.thankYouSentFrance }),
  },
  'Gift For': {
    from: ['giftFor'],
    value: (guest) => ({ kind: 'multi', value: guest.giftFor.map((wedding) => RESPONSE_LABEL[wedding]) }),
  },
};

/** Columns whose value depends on more than one row, and where each ends up. */
export const LINKED_COLUMNS: Record<string, Record<string, string>> = {
  guests: { id: 'page ID, or the ID map', householdId: 'Related Guests' },
  events: { id: 'page ID, or the ID map', dayId: 'Day' },
  days: { id: 'page ID, or the ID map' },
  households: { id: 'Related Guests' },
  rsvp_submissions: {
    id: 'one response page each',
    wedding: 'Event',
    householdId: 'finds the household whose replies changed',
    kind: 'a reset clears the reply; an import with no event list stays without one',
    submittedByGuestId: 'Response (title)',
    submittedAt: 'Submitted At, Last RSVP',
    status: 'Status, worked out again for the people still on the page',
    guestsAttending: 'Guests Attending',
    dietary: 'Dietary Needs',
    message: 'Message',
    details: 'Details',
    notionPageId: 'finds the page',
  },
  rsvp_answers: {
    guestId: 'Guest, Details',
    wedding: 'Event',
    attending: 'Details, Status, RSVP',
    submissionId: 'which response page',
    stayingFriday: 'Staying Fri Night',
    stayingSaturday: 'Staying Sat Night',
  },
  rsvp_event_choices: {
    guestId: 'Events Attending',
    eventId: 'Details, Events Attending',
    attending: 'Details, Events Attending',
  },
};

const NOTES = 'Notion keeps notes as page text, which the old site never reads. The runbook exports them as CSV';
const STAMP = 'Notion keeps its own; only used to find what changed';

/** Columns left behind on purpose. */
export const SKIPPED_COLUMNS: Record<string, Record<string, string>> = {
  households: {
    addressChecked: 'Notion has no column for it, and checking again is one press',
    label: 'Only the admin screens show it, and Notion has no household rows',
    notes: NOTES,
    createdAt: STAMP,
    updatedAt: STAMP,
    removedAt: 'A merged-away household has no members left, so its links go with them',
  },
  guests: {
    isTest: 'Notion has no such column. The old site knows test guests by name (src/lib/test-guests.ts)',
    roomPaid: 'Notion has no column for it. The backup keeps it',
    roomPaidOn: 'Notion has no column for it. The backup keeps it',
    isStaff: 'Notion has no such column, and its budget would count them. The backup keeps it',
    notionRsvpStatus: 'The value Notion had at import. RSVP is worked out from the answers instead',
    notes: NOTES,
    createdAt: STAMP,
    updatedAt: STAMP,
  },
  days: {
    bedCap: 'Written into a Notion formula, which the API cannot change',
    sortOrder: 'Notion sorts days by date',
    notes: NOTES,
    createdAt: STAMP,
    updatedAt: STAMP,
    removedAt: 'Days are planning data with expenses linked to them in Notion, so a removed day keeps its page',
  },
  events: { notes: NOTES, createdAt: STAMP, updatedAt: STAMP },
  rsvp_submissions: {
    channel: 'Notion has no column for it. It stays in the backup',
    receivedVia: 'Notion has no column for how a reply arrived. It stays in the backup',
    submittedByAdminId: 'Notion has no record of admins',
    payload: 'The raw request. Everything the old site reads is copied from the other columns',
    notes: NOTES,
    createdAt: STAMP,
  },
  rsvp_answers: {
    answeredAt: 'Same moment as the submission, which is copied',
    notes: NOTES,
    createdAt: STAMP,
    updatedAt: STAMP,
  },
  rsvp_event_choices: {
    submissionId: 'Follows the answer, which is copied',
    notes: NOTES,
    createdAt: STAMP,
    updatedAt: STAMP,
  },
};

// ── Reading Postgres ────────────────────────────────────────────────────────

async function loadRows(db: Database) {
  return db.transaction(
    async (tx) => ({
      guests: await tx.select().from(schema.guests),
      days: await tx.select().from(schema.days),
      events: await tx.select().from(schema.events),
      submissions: await tx.select().from(schema.rsvpSubmissions),
      answers: await tx.select().from(schema.rsvpAnswers),
      choices: await tx.select().from(schema.rsvpEventChoices),
      households: await tx.select().from(schema.households),
    }),
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** Rows touched since `since`: by the audit log, and by their own dates in case a script skipped the log. */
async function changedSince(db: Database, rows: Awaited<ReturnType<typeof loadRows>>, since: Date) {
  const guests = new Set<string>();
  const households = new Set<string>();
  const events = new Set<string>();
  const days = new Set<string>();

  for (const entry of await db.select().from(schema.auditLog).where(gte(schema.auditLog.at, since))) {
    const [key] = entry.rowKey.split(':');
    switch (snake(entry.tableName)) {
      case 'guests':
      case 'rsvp_answers':
      case 'rsvp_event_choices':
        guests.add(key);
        break;
      case 'households':
        households.add(key);
        break;
      case 'events':
        events.add(key);
        break;
      case 'days':
        days.add(key);
    }
    // The household someone left has to lose its links to them too.
    for (const side of [entry.before, entry.after]) {
      const household = side?.householdId ?? side?.household_id;
      if (typeof household === 'string') households.add(household);
    }
  }

  const recent = (row: { createdAt: Date; updatedAt?: Date }) => row.createdAt >= since || (row.updatedAt ?? row.createdAt) >= since;
  for (const row of rows.guests) if (recent(row)) guests.add(row.id);
  for (const row of [...rows.answers, ...rows.choices]) if (recent(row)) guests.add(row.guestId);
  for (const row of rows.households) if (recent(row)) households.add(row.id);
  for (const row of rows.submissions) if (recent(row) || row.submittedAt >= since) households.add(row.householdId);
  for (const row of rows.events) if (recent(row)) events.add(row.id);
  for (const row of rows.days) if (recent(row)) days.add(row.id);

  for (const row of rows.guests) if (guests.has(row.id)) households.add(row.householdId);
  return { households, events, days };
}

// ── Planning ────────────────────────────────────────────────────────────────

const fullName = (guest: Guest) => `${guest.firstName} ${guest.lastName}`.trim();

function build<Row>(rules: Record<string, FieldRule<Row>>, row: Row): Fields {
  return Object.fromEntries(Object.entries(rules).map(([property, rule]) => [property, rule.value(row)]));
}

export async function planCopyBack({
  db,
  notion,
  databases,
  since,
  idMap,
  onlyTestGuests = false,
}: {
  db: Database;
  notion: NotionApi;
  databases: NotionDatabases;
  since: Date;
  idMap: IdMap;
  onlyTestGuests?: boolean;
}): Promise<Plan> {
  const rows = await loadRows(db);
  const changed = await changedSince(db, rows, since);

  const daysDatabase: string | undefined = (await notion.describe(databases.events)).Day?.relation?.database_id;
  if (!daysDatabase) throw new Error('The Event Catalog has no Day link, so the Wedding Timeline cannot be found.');
  const live: Record<CopiedTable, Map<string, NotionPage>> = {
    days: new Map(),
    events: new Map(),
    guests: new Map(),
    responses: new Map(),
  };
  for (const [table, database] of [
    ['days', daysDatabase],
    ['events', databases.events],
    ['guests', databases.guests],
    ['responses', databases.responses],
  ] as const) {
    for (const page of await notion.queryAll(database)) live[table].set(page.id, page);
  }

  const plan: Plan = { changes: [], adopted: [], warnings: [], problems: [], daysDatabase };
  const guestById = new Map(rows.guests.map((guest) => [guest.id, guest]));
  const homeById = new Map(rows.households.map((home) => [home.id, home]));
  const eventById = new Map(rows.events.map((event) => [event.id, event]));

  // ── Which page is which row ──
  const pageOf: Record<'days' | 'events' | 'guests', Map<string, string>> = {
    days: new Map(),
    events: new Map(),
    guests: new Map(),
  };
  const taken = new Set<string>();
  for (const table of ['days', 'events', 'guests'] as const) {
    for (const { id } of rows[table]) {
      const recorded = idMap[table][id];
      const page = recorded ?? (live[table].has(id) ? id : undefined);
      if (!page) continue;
      if (!live[table].has(page)) {
        plan.problems.push(
          `${table} ${id}: its recorded Notion page ${page} is missing. If it was made in the last minute, wait and run again. Otherwise restore it from Notion's trash.`
        );
      }
      pageOf[table].set(id, page);
      taken.add(page);
    }
  }
  const link = (table: 'days' | 'events' | 'guests', id: string) => pageOf[table].get(id) ?? id;
  const guestOfPage = new Map([...pageOf.guests].map(([id, page]) => [page, id]));

  /** Finds the page for a row, looking by name if a cut-off copy may have made it. */
  function locate(table: 'days' | 'events' | 'guests', row: { id: string; createdAt: Date }, label: string, matches: (page: NotionPage) => boolean) {
    const known = pageOf[table].get(row.id);
    if (known) return known;
    if (row.createdAt < since) {
      plan.problems.push(
        `${table} "${label}" is older than --since but has no Notion page. Restore it from Notion's trash so its links keep working, or use the real cutover time.`
      );
    }
    const found = [...live[table].values()].filter((page) => !taken.has(page.id) && matches(page));
    if (found.length > 1) plan.problems.push(`${table} "${label}": several unknown Notion pages have this name.`);
    if (found.length !== 1) return undefined;
    const pageId = found[0].id;
    pageOf[table].set(row.id, pageId);
    if (table === 'guests') guestOfPage.set(pageId, row.id);
    taken.add(pageId);
    plan.adopted.push({ table, key: row.id, pageId, label });
    return pageId;
  }

  function propose(table: CopiedTable, key: string, pageId: string | undefined, label: string, wanted: Fields) {
    const page = pageId ? live[table].get(pageId) : undefined;
    const fields = Object.entries(wanted)
      .filter(([property, value]) => !page || !same(value, read(page, property, value.kind as Kind)))
      .map(([property, after]) => ({ property, before: page ? read(page, property, after.kind).value : null, after }));
    if (!page) plan.changes.push({ table, action: 'create', key, label, fields });
    else if (fields.length) plan.changes.push({ table, action: 'update', key, pageId, label, fields });
  }

  // ── Days and events. Real ones are shared by everybody, so a rehearsal leaves them alone ──
  if (!onlyTestGuests) {
    for (const day of rows.days) {
      if (!changed.days.has(day.id) || (day.removedAt && !pageOf.days.has(day.id))) continue;
      const page = locate('days', day, day.name, (candidate) => read(candidate, 'Event', 'title').value === day.name);
      propose('days', day.id, page, day.name, build(DAY_FIELDS, day));
    }
    for (const event of rows.events) {
      if (!changed.events.has(event.id) || (event.removedAt && !pageOf.events.has(event.id))) continue;
      const page = locate(
        'events',
        event,
        event.name,
        (candidate) =>
          read(candidate, 'Event Name', 'title').value === event.name &&
          read(candidate, 'Wedding', 'select').value === EVENT_LABEL[event.wedding]
      );
      propose('events', event.id, page, event.name, {
        ...build(EVENT_FIELDS, event),
        Day: { kind: 'relation', value: event.dayId ? [link('days', event.dayId)] : [] },
      });
    }
  }

  // ── Which households are affected ──
  // Notion may still link people Postgres has separated, so follow its links and
  // shared responses until nothing new turns up.
  const affected = new Set(changed.households);
  const membersOf = Map.groupBy(rows.guests, (guest) => guest.householdId);
  if (onlyTestGuests) {
    for (const household of affected) {
      if (!(membersOf.get(household) ?? []).every((guest) => guest.isTest)) affected.delete(household);
    }
  }
  const linkedGroups = [
    ...[...live.guests.values()].map((page) => [page.id, ...(read(page, 'Related Guests', 'relation').value as string[])]),
    ...[...live.responses.values()].map((page) => read(page, 'Guest', 'relation').value as string[]),
  ].map((pages) => [...new Set(pages.flatMap((page) => guestById.get(guestOfPage.get(page) ?? '')?.householdId ?? []))]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const group of linkedGroups) {
      if (!group.some((household) => affected.has(household))) continue;
      for (const household of group) {
        if (affected.has(household)) continue;
        affected.add(household);
        grew = true;
      }
    }
  }

  const scope = rows.guests.filter((guest) => affected.has(guest.householdId));
  if (onlyTestGuests && scope.some((guest) => !guest.isTest)) {
    throw new Error('A test guest is linked to a real guest, so --only-test-guests cannot continue safely.');
  }

  /** Made and removed again since the cutover, so Notion never needs to hear of it. */
  const gone = (table: 'days' | 'events', id: string) =>
    !pageOf[table].has(id) && Boolean(rows[table].find((row) => row.id === id)?.removedAt);
  const answersOf = Map.groupBy(rows.answers, (answer) => answer.guestId);
  const choicesOf = Map.groupBy(rows.choices, (choice) => choice.guestId);
  const submissionById = new Map(rows.submissions.map((submission) => [submission.id, submission]));
  /** Replies that still count: not reset, and the invitation not withdrawn. */
  const standing = (guest: Guest) =>
    (answersOf.get(guest.id) ?? []).filter((answer) => answer.attending !== null && !isWithdrawn(guest, answer.wedding));
  const chosenEvents = (guest: Guest, wedding: Wedding) =>
    (choicesOf.get(guest.id) ?? [])
      .filter((choice) => choice.attending && eventById.get(choice.eventId)?.wedding === wedding && !gone('events', choice.eventId))
      .map((choice) => choice.eventId);

  // ── Guests ──
  const copied = scope.filter((guest) => !guest.removedAt || pageOf.guests.has(guest.id));
  // Everyone is found first, because each guest links to the others.
  for (const guest of copied) {
    locate(
      'guests',
      guest,
      fullName(guest),
      (candidate) =>
        read(candidate, 'First Name', 'text').value === guest.firstName &&
        read(candidate, 'Last Name', 'text').value === guest.lastName
    );
  }
  for (const guest of copied) {
    const label = fullName(guest);
    const page = pageOf.guests.get(guest.id);
    const home = homeById.get(guest.householdId)!;
    const wanted = { ...build(GUEST_FIELDS, guest), ...build(HOUSEHOLD_FIELDS, home) };
    // A page made by this script needs a title to be findable in Notion.
    if (page !== guest.id && !guest.invitationTitle) wanted['Name of Guest'] = { kind: 'title', value: label };

    wanted['Related Guests'] = {
      kind: 'relation',
      value: guest.removedAt
        ? []
        : (membersOf.get(guest.householdId) ?? [])
            .filter((other) => other.id !== guest.id && !other.removedAt)
            .map((other) => link('guests', other.id)),
    };

    // Someone who never answered may have a status typed by hand. Leave it.
    if (answersOf.has(guest.id)) {
      const replies = standing(guest).filter((answer) => isInvited(guest, answer.wedding));
      const attending = replies.filter((answer) => answer.attending);
      const status =
        replies.length === 0 ? '' : attending.length === 0 ? 'Declined' : attending.length === replies.length ? 'Attending' : 'Partial';
      const current = read(page ? live.guests.get(page) : undefined, 'RSVP', 'status').value as string;
      // `Maybe`, `Invite Sent` and the like already mean "not replied".
      if (status || REPLIED.includes(current)) wanted.RSVP = { kind: 'status', value: status || 'Not Started' };
      const last = replies
        .map((answer) => submissionById.get(answer.submissionId)?.submittedAt.toISOString() ?? '')
        .sort()
        .at(-1);
      wanted['Last RSVP'] = { kind: 'time', value: last ?? '' };
      wanted['Events Attending'] = {
        kind: 'relation',
        value: attending.flatMap((answer) => chosenEvents(guest, answer.wedding)).map((id) => link('events', id)),
      };
      const france = attending.find((answer) => answer.wedding === 'france');
      wanted['Staying Fri Night'] = { kind: 'checkbox', value: france?.stayingFriday ?? false };
      wanted['Staying Sat Night'] = { kind: 'checkbox', value: france?.stayingSaturday ?? false };
    }

    if (home.mailingAddress && !pinMatches(home)) {
      plan.warnings.push(`${label}: the address is copied, but its map pin is not right. Fix the pin in Notion if you need it.`);
    }
    if (guest.removedAt) {
      plan.warnings.push(`${label} was removed: the Notion page stays, invited to nothing. If it was a duplicate, the shared name can confuse login.`);
    }
    if (guest.isTest && !page) {
      plan.warnings.push(`${label} is a new test guest: the old site counts them as real until the name is in src/lib/test-guests.ts.`);
    }
    propose('guests', guest.id, page, label, wanted);
  }

  // ── Responses ──
  interface Group {
    /** `householdId:submissionId`, naming the newest of the submissions. */
    key: string;
    submission: Submission;
    submissions: Set<Submission>;
    members: Guest[];
  }
  const groups = new Map<string, Group>();
  for (const guest of scope) {
    for (const answer of standing(guest)) {
      const home = `${guest.householdId}:${answer.wedding}`;
      const submission = submissionById.get(answer.submissionId)!;
      const group = groups.get(home) ?? { key: '', submission, submissions: new Set(), members: [] };
      group.members.push(guest);
      group.submissions.add(submission);
      if (savedAt(submission) > savedAt(group.submission)) group.submission = submission;
      group.key = `${guest.householdId}:${group.submission.id}`;
      groups.set(home, group);
    }
  }

  const scopeIds = new Set(scope.map((guest) => guest.id));
  const candidates = [...live.responses.values()]
    .map((page) => ({
      page,
      wedding: WEDDINGS.find((wedding) => RESPONSE_LABEL[wedding] === read(page, 'Event', 'select').value),
      guests: (read(page, 'Guest', 'relation').value as string[]).map((id) => guestOfPage.get(id) ?? id),
      at: Date.parse(read(page, 'Submitted At', 'time').value as string) || 0,
    }))
    .filter(({ wedding, guests }) => wedding && guests.some((id) => scopeIds.has(id)));

  // Best match first: the recorded page, then whichever shares most people.
  const matches = [...groups.values()]
    .flatMap((group) =>
      candidates
        .filter((candidate) => candidate.wedding === group.submission.wedding)
        .map((candidate) => ({
          group,
          candidate,
          recorded: idMap.responses[group.key] === candidate.page.id ? 1 : 0,
          shared: group.members.filter((guest) => candidate.guests.includes(guest.id)).length,
          original: group.submission.notionPageId === candidate.page.id ? 1 : 0,
        }))
    )
    .filter(({ recorded, shared }) => recorded || shared)
    .sort(
      (a, b) =>
        b.recorded - a.recorded ||
        b.shared - a.shared ||
        b.original - a.original ||
        b.candidate.at - a.candidate.at ||
        (a.group.key < b.group.key ? -1 : 1)
    );
  const pageOfGroup = new Map<string, string>();
  const claimed = new Set<string>();
  for (const { group, candidate } of matches) {
    if (pageOfGroup.has(group.key) || claimed.has(candidate.page.id)) continue;
    pageOfGroup.set(group.key, candidate.page.id);
    claimed.add(candidate.page.id);
  }

  // A reply Notion has and Postgres doesn't, such as one sent to the old site, must not be lost.
  for (const { page, wedding, guests, at } of candidates) {
    const members = guests.flatMap((id) => guestById.get(id) ?? []);
    const households = new Set(members.map((guest) => guest.householdId));
    const answered = new Set(members.flatMap((guest) => (answersOf.get(guest.id) ?? []).map((answer) => answer.submissionId)));
    const newest = Math.max(
      0,
      ...rows.submissions
        .filter((row) => row.wedding === wedding && (households.has(row.householdId) || answered.has(row.id) || row.notionPageId === page.id))
        .map((row) => row.submittedAt.getTime())
    );
    if (at - newest >= 60_000) {
      plan.problems.push(
        `Notion has a newer ${RESPONSE_LABEL[wedding!]} reply than Postgres for ${members.map(fullName).join(', ')} (page ${page.id}). Decide which one is right first.`
      );
    }
  }

  for (const { key, submission, submissions, members } of groups.values()) {
    const { wedding } = submission;
    const label = RESPONSE_LABEL[wedding];
    const pageId = pageOfGroup.get(key);
    const attending = members.filter((guest) => answersOf.get(guest.id)!.some((answer) => answer.wedding === wedding && answer.attending));

    // The names as typed, unless the page now covers other people than that reply did.
    const typed = submission.guestsAttending.split(',').map((name) => name.trim()).filter(Boolean);
    const names = submissions.size === 1 && typed.length === attending.length ? submission.guestsAttending : attending.map(fullName).join(', ');

    const eventSets = attending.map((guest) => chosenEvents(guest, wedding).sort());
    if (new Set(eventSets.map((set) => set.join())).size > 1) {
      plan.warnings.push(
        `${members.map(fullName).join(', ')}: they chose different ${label} events. Notion keeps one list per household, so all calendars will show all of them.`
      );
    }
    const silent = (membersOf.get(members[0].householdId) ?? []).filter(
      (guest) => !guest.removedAt && !members.includes(guest) && isInvited(guest, wedding) && !isWithdrawn(guest, wedding)
    );
    if (silent.length) {
      plan.warnings.push(
        `${silent.map(fullName).join(', ')}: not replied for ${label}, but others in the household have. The old site's form will show them as not coming.`
      );
    }
    const events = [...new Set(eventSets.flat())].map((id) => link('events', id));
    const hasChoices = members.some((guest) =>
      (choicesOf.get(guest.id) ?? []).some((choice) => eventById.get(choice.eventId)?.wedding === wedding)
    );
    const { eventsAttending: _events, attendance: _attendance, ...extras } = submission.details;

    const wanted: Fields = {
      Guest: { kind: 'relation', value: members.map((guest) => link('guests', guest.id)) },
      Event: { kind: 'select', value: label },
      'Submitted At': { kind: 'time', value: submission.submittedAt.toISOString() },
      Status: {
        kind: 'select',
        value: attending.length === 0 ? 'Declined' : attending.length === members.length ? 'Attending' : 'Partial',
      },
      'Guests Attending': text(names),
      'Dietary Needs': text(submission.dietary),
      Message: text(submission.message),
      Details: {
        kind: 'details',
        value: {
          ...extras,
          // No list at all means "never asked", which leaves the form's choices blank.
          ...(hasChoices || submission.kind === 'reply' ? { eventsAttending: events } : {}),
          attendance: members.map((guest) => ({ guestId: link('guests', guest.id), attending: attending.includes(guest) })),
        },
      },
    };
    const submitter = members.find((guest) => guest.id === submission.submittedByGuestId);
    const page = pageId ? live.responses.get(pageId) : undefined;
    if (submitter || !page || !same(wanted.Guest, read(page, 'Guest', 'relation'))) {
      wanted.Response = { kind: 'title', value: `${fullName(submitter ?? members[0])} — ${label}` };
    }
    propose('responses', key, pageId, `${members.map(fullName).join(', ')}, ${label}`, wanted);
  }

  for (const { page, guests, wedding } of candidates) {
    if (claimed.has(page.id)) continue;
    const names = guests.map((id) => (guestById.has(id) ? fullName(guestById.get(id)!) : id)).join(', ');
    if (guests.some((id) => !scopeIds.has(id))) {
      plan.problems.push(`The response page ${page.id} also covers someone Postgres doesn't know. Check it by hand.`);
    }
    plan.changes.push({
      table: 'responses',
      action: 'trash',
      key: page.id,
      pageId: page.id,
      label: `${names}, ${RESPONSE_LABEL[wedding!]}`,
      fields: [],
    });
  }

  // A link to a row that has no page and isn't being made would be refused by Notion.
  const making = new Set(plan.changes.filter((change) => change.action === 'create').map((change) => change.key));
  for (const change of plan.changes) {
    for (const { property, after } of change.fields) {
      if (after.kind !== 'relation') continue;
      for (const id of after.value) {
        if (!making.has(id) && !live.days.has(id) && !live.events.has(id) && !live.guests.has(id)) {
          plan.problems.push(`${change.label}: "${property}" points at ${id}, which has no Notion page.`);
        }
      }
    }
  }
  return plan;
}

// ── Writing ─────────────────────────────────────────────────────────────────

/** Turns row IDs into the page IDs they were given, wherever they appear. */
function withPages(value: Value, pages: Map<string, string>): Value {
  if (value.kind === 'relation') return { kind: 'relation', value: value.value.map((id) => pages.get(id) ?? id) };
  if (value.kind !== 'details') return value;
  const details = { ...value.value } as { eventsAttending?: string[]; attendance: { guestId: string; attending: boolean }[] };
  if (details.eventsAttending) details.eventsAttending = details.eventsAttending.map((id) => pages.get(id) ?? id);
  details.attendance = details.attendance.map((entry) => ({ ...entry, guestId: pages.get(entry.guestId) ?? entry.guestId }));
  return { kind: 'details', value: { ...details } };
}

/** `saveIdMap` runs after every new page, so stopping at any moment loses nothing. */
export async function applyCopyBack({
  plan,
  notion,
  databases,
  idMap,
  saveIdMap,
  onChange = () => {},
}: {
  plan: Plan;
  notion: NotionApi;
  databases: NotionDatabases;
  idMap: IdMap;
  saveIdMap: (map: IdMap) => void;
  onChange?: (change: Change) => void;
}): Promise<void> {
  if (plan.problems.length) throw new Error('Nothing was written: the plan has problems to solve first.');

  const pages = new Map<string, string>();
  const remember = (table: CopiedTable, key: string, pageId: string) => {
    idMap[table][key] = pageId;
    pages.set(key, pageId);
    saveIdMap(idMap);
  };
  for (const { table, key, pageId } of plan.adopted) remember(table, key, pageId);

  const properties = (fields: Change['fields']): NotionProperties =>
    Object.fromEntries(fields.map(({ property, after }) => [property, write(withPages(after, pages))]));
  const databaseOf = { ...databases, days: plan.daysDatabase };

  // Links need both ends, so new guests are all made before anyone is linked.
  const links: Change[] = [];
  for (const table of ['days', 'events', 'guests'] as const) {
    for (const change of plan.changes.filter((item) => item.table === table && item.action === 'create')) {
      const later = change.fields.filter(({ property }) => property === 'Related Guests');
      const page = await notion.createPage(
        databaseOf[table],
        properties(change.fields.filter((field) => !later.includes(field)))
      );
      remember(table, change.key, page.id);
      if (later.some(({ after }) => (after.value as string[]).length)) links.push({ ...change, pageId: page.id, fields: later });
      onChange(change);
    }
  }
  for (const change of links) await notion.updatePage(change.pageId!, { properties: properties(change.fields) });

  for (const change of plan.changes.filter((item) => item.action === 'update')) {
    await notion.updatePage(change.pageId!, { properties: properties(change.fields) });
    onChange(change);
  }
  for (const change of plan.changes.filter((item) => item.table === 'responses' && item.action === 'create')) {
    const page = await notion.createPage(databases.responses, properties(change.fields));
    remember('responses', change.key, page.id);
    onChange(change);
  }
  // Last, so a copy that stops early never leaves a guest with no reply at all.
  for (const change of plan.changes.filter((item) => item.action === 'trash')) {
    await notion.updatePage(change.pageId!, { archived: true });
    onChange(change);
  }
}
