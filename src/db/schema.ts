/**
 * The whole database, in one place. Postgres 18, Drizzle.
 *
 * Rules that hold across every table:
 *
 * - **Rows that came from Notion keep their Notion page ID as `id`.** Those IDs
 *   are baked into calendar links, session cookies and stored event choices.
 *   Rows created later get a UUID from Postgres; nothing needs to tell them apart.
 * - **Every data table has `notes`**: free text for Sam and Margaux, never shown
 *   to guests. Tables that exist for sign-in, email logs or history don't.
 *   `NO_NOTES_TABLES` lists the exceptions and a unit test enforces the rest.
 * - **Nothing is deleted.** Rows are hidden with `removedAt` or a `disabled…At`.
 * - **Facts are stored, summaries are calculated.** RSVP status, headcounts and
 *   budget totals are queries, never columns.
 *
 * Relative imports here must stay extension-free and Astro-free: scripts load
 * this file through tsx and drizzle-kit.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  pgView,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const wedding = pgEnum('wedding', ['nyc', 'france']);
/** Where a change came from. */
export const channel = pgEnum('channel', ['website', 'admin', 'claude', 'chatgpt', 'script', 'import']);

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

const id = () => uuid('id').primaryKey().defaultRandom();
const notes = () => text('notes').notNull().default('');
const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const money = (name: string) => numeric(name, { precision: 12, scale: 2, mode: 'number' });
const textList = (name: string) =>
  text(name)
    .array()
    .notNull()
    .default(sql`'{}'::text[]`);
const stamps = () => ({
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at')
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});
const removable = () => ({ ...stamps(), removedAt: at('removed_at') });

/** Where a guest is treated as being from. It decides their language and registry, not where their post goes. */
export const COUNTRIES = ['USA', 'FRANCE', 'UNITED KINGDOM', 'CANADA'] as const;
/** What came of checking a household's address with Google. Empty when it hasn't been, or has changed since. */
export const ADDRESS_CHECKS = ['confirmed', 'kept as typed'] as const;
export const MAIL_STATUSES = ['N/A', 'Pending', 'Stamped and ready', 'Mailed', 'Received'] as const;

// ── Guests ──────────────────────────────────────────────────────────────────

/** The people who RSVP together. Replaces the closure over Notion's `Related Guests`. */
export const households = pgTable('households', {
  id: id(),
  /** For the admin screens only. Never printed or shown to guests. */
  label: text('label').notNull().default(''),
  /** The first is for new envelopes. The others were printed once, and are kept so people can still log in with them. */
  envelopeNames: textList('envelope_names'),
  mailingAddress: text('mailing_address'),
  /** Notion's place object as stored: coordinates, place IDs. Only fits the address it names. */
  mailingPlace: jsonb('mailing_place').$type<Record<string, unknown>>(),
  apartment: text('apartment'),
  addressChecked: text('address_checked', { enum: ADDRESS_CHECKS }),
  notes: notes(),
  ...removable(),
});

/**
 * Until a later migration drops them, the database also has the address and envelope columns here that
 * moved to `households`. Triggers keep them the same for code from before 3.3.3, and nothing here may read them.
 */
export const guests = pgTable(
  'guests',
  {
    id: id(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull().default(''),
    /** `Name of Guest`: the name printed on the invitation. A login fallback. */
    invitationTitle: text('invitation_title').notNull().default(''),
    /** `Also Known As`, one name per entry. */
    aka: textList('aka'),
    groups: textList('groups'),
    email: text('email'),
    country: text('country'),
    car: text('car'),
    dietary: text('dietary'),
    /** At most one of plus-one, child, baby and staff: see `guests_one_kind`. */
    isPlusOne: boolean('is_plus_one').notNull().default(false),
    isChild: boolean('is_child').notNull().default(false),
    isBaby: boolean('is_baby').notNull().default(false),
    /** 🤖 synthetic guests. Left out of counts, exports and email. */
    isTest: boolean('is_test').notNull().default(false),
    /** Working the wedding, such as a photographer. Can log in, but is never counted or sent an invitation. */
    isStaff: boolean('is_staff').notNull().default(false),
    invitedNyc: boolean('invited_nyc').notNull().default(false),
    invitedFrance: boolean('invited_france').notNull().default(false),
    /** Set = invitation withdrawn. `invited…` stays true so enabling restores it. */
    disabledNycAt: at('disabled_nyc_at'),
    disabledFranceAt: at('disabled_france_at'),
    mailStatusNyc: text('mail_status_nyc', { enum: MAIL_STATUSES }).notNull().default('N/A'),
    mailStatusFrance: text('mail_status_france', { enum: MAIL_STATUSES }).notNull().default('N/A'),
    thankYouSentNyc: boolean('thank_you_sent_nyc').notNull().default(false),
    thankYouSentFrance: boolean('thank_you_sent_france').notNull().default(false),
    /** Euros they paid us back for sleeping at the Village. Null = not paid. Here, not on the answer, so a new RSVP can't clear it. */
    roomPaid: money('room_paid'),
    roomPaidOn: date('room_paid_on', { mode: 'string' }),
    giftFor: wedding('gift_for')
      .array()
      .notNull()
      .default(sql`'{}'::wedding[]`),
    /**
     * Notion's hand-editable `RSVP` status at import. Only the budget proof and
     * the import report read it; live status comes from `rsvp_answers`.
     */
    notionRsvpStatus: text('notion_rsvp_status'),
    notes: notes(),
    ...removable(),
  },
  (t) => [
    index('guests_household_idx').on(t.householdId),
    check(
      'guests_one_kind',
      sql`${t.isPlusOne}::int + ${t.isChild}::int + ${t.isBaby}::int + ${t.isStaff}::int <= 1`
    ),
  ]
);

/**
 * `Wedding Timeline`: one row per day of either wedding. Everyone invited to a
 * wedding is invited to all of its days, so guests are never listed per day.
 */
export const days = pgTable('days', {
  id: id(),
  wedding: wedding('wedding').notNull(),
  name: text('name').notNull(),
  date: date('date', { mode: 'string' }),
  status: text('status'),
  /** Beds on site that night. Null = nobody stays. */
  bedCap: integer('bed_cap'),
  sortOrder: integer('sort_order').notNull().default(0),
  notes: notes(),
  ...removable(),
});

/** `Event Catalog`. Clearing `showOnWebsite` cancels an event everywhere at once. */
export const events = pgTable(
  'events',
  {
    id: id(),
    wedding: wedding('wedding').notNull(),
    type: text('type', { enum: ['Core', 'Optional'] }).notNull().default('Core'),
    dayId: uuid('day_id').references(() => days.id),
    name: text('name').notNull(),
    nameFr: text('name_fr'),
    date: date('date', { mode: 'string' }),
    /** Display only, such as "6:00 PM". */
    time: text('time'),
    timeFr: text('time_fr'),
    /** Calendar files use these two, never `time`. */
    startTime: text('start_time'),
    duration: text('duration'),
    location: text('location'),
    locationFr: text('location_fr'),
    description: text('description'),
    descriptionFr: text('description_fr'),
    showOnWebsite: boolean('show_on_website').notNull().default(false),
    notes: notes(),
    ...removable(),
  },
  (t) => [index('events_wedding_idx').on(t.wedding)]
);

// ── RSVPs ───────────────────────────────────────────────────────────────────

/** How a reply reached us. Anything but `website` was entered by Sam or Margaux. */
export const RECEIVED_VIA = ['website', 'in person', 'phone', 'text', 'email', 'mail', 'other'] as const;

/** The guest-facing extras: accommodation, nights, allergens, transport. */
export type SubmissionDetails = Record<string, unknown>;

/**
 * Every reply and every reset, exactly as received. Append-only: a trigger
 * refuses changes to anything but `notes`.
 */
export const rsvpSubmissions = pgTable(
  'rsvp_submissions',
  {
    id: id(),
    wedding: wedding('wedding').notNull(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id),
    kind: text('kind', { enum: ['reply', 'reset', 'import'] }).notNull(),
    channel: channel('channel').notNull(),
    /** Null for resets, and for imports where Notion didn't record it. */
    receivedVia: text('received_via', { enum: RECEIVED_VIA }),
    /** The guest who was signed in. Null for admin, script and import. */
    submittedByGuestId: uuid('submitted_by_guest_id').references(() => guests.id),
    submittedByAdminId: uuid('submitted_by_admin_id'),
    submittedAt: at('submitted_at').notNull().defaultNow(),
    status: text('status', { enum: ['Attending', 'Declined', 'Partial'] }),
    /** Attendee names as typed. The human-readable record; never used to decide attendance. */
    guestsAttending: text('guests_attending').notNull().default(''),
    dietary: text('dietary'),
    message: text('message'),
    details: jsonb('details').$type<SubmissionDetails>().notNull().default({}),
    /** The whole request, or the whole Notion row, so nothing is ever lost. */
    payload: jsonb('payload').$type<unknown>().notNull(),
    /** Set on imports. A Notion row edited between two imports adds a second submission. */
    notionPageId: uuid('notion_page_id'),
    notes: notes(),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('rsvp_submissions_household_idx').on(t.householdId, t.wedding, t.submittedAt),
    uniqueIndex('rsvp_submissions_notion_idx')
      .on(t.notionPageId, t.submittedAt)
      .where(sql`${t.notionPageId} is not null`),
    check('rsvp_submissions_status', sql`(${t.kind} = 'reset') = (${t.status} is null)`),
  ]
);

/** Each guest's current answer for a wedding. No row, or a null `attending`, = not replied. */
export const rsvpAnswers = pgTable(
  'rsvp_answers',
  {
    guestId: uuid('guest_id')
      .notNull()
      .references(() => guests.id),
    wedding: wedding('wedding').notNull(),
    /** Null after a reset. */
    attending: boolean('attending'),
    submissionId: uuid('submission_id')
      .notNull()
      .references(() => rsvpSubmissions.id),
    answeredAt: at('answered_at').notNull(),
    stayingFriday: boolean('staying_friday').notNull().default(false),
    stayingSaturday: boolean('staying_saturday').notNull().default(false),
    notes: notes(),
    ...stamps(),
  },
  (t) => [
    primaryKey({ columns: [t.guestId, t.wedding] }),
    check(
      'rsvp_answers_nights',
      sql`${t.attending} is true or not (${t.stayingFriday} or ${t.stayingSaturday})`
    ),
  ]
);

/** The events a guest is coming to. Kept and set to false rather than deleted. */
export const rsvpEventChoices = pgTable(
  'rsvp_event_choices',
  {
    guestId: uuid('guest_id')
      .notNull()
      .references(() => guests.id),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id),
    attending: boolean('attending').notNull(),
    submissionId: uuid('submission_id')
      .notNull()
      .references(() => rsvpSubmissions.id),
    notes: notes(),
    ...stamps(),
  },
  (t) => [
    primaryKey({ columns: [t.guestId, t.eventId] }),
    index('rsvp_event_choices_event_idx').on(t.eventId),
  ]
);

// ── Budget. France is in euros, New York in dollars; never added together ───

export const PRICING_RULES = [
  'Standard',
  'Staff tiers (Friday)',
  'Staff tiers (Saturday)',
  'Staff tiers (Sunday)',
  'Per housed guest',
] as const;

export const budgetCategories = pgTable('budget_categories', {
  id: id(),
  name: text('name').notNull(),
  /** `France Budget (€)`. */
  franceBudget: money('france_budget'),
  sortOrder: integer('sort_order').notNull().default(0),
  notes: notes(),
  ...removable(),
});

export const vendors = pgTable('vendors', {
  id: id(),
  wedding: wedding('wedding').notNull(),
  name: text('name').notNull(),
  contact: text('contact'),
  notes: notes(),
  ...removable(),
});

export const expenses = pgTable(
  'expenses',
  {
    id: id(),
    wedding: wedding('wedding').notNull(),
    name: text('name').notNull(),
    categoryId: uuid('category_id').references(() => budgetCategories.id),
    vendorId: uuid('vendor_id').references(() => vendors.id),
    dayId: uuid('day_id').references(() => days.id),
    status: text('status').notNull().default('Not started'),
    /** Negative for a discount or a repayment. */
    unitPrice: money('unit_price'),
    contractQty: money('contract_qty'),
    perGuestPrice: boolean('per_guest_price').notNull().default(false),
    adultOnly: boolean('adult_only').notNull().default(false),
    childOnly: boolean('child_only').notNull().default(false),
    excluded: boolean('excluded').notNull().default(false),
    /** Null = `Standard`. */
    pricingRule: text('pricing_rule', { enum: PRICING_RULES }),
    paidDirectly: money('paid_directly'),
    dueDate: date('due_date', { mode: 'string' }),
    foodSelections: textList('food_selections'),
    notes: notes(),
    ...removable(),
  },
  (t) => [index('expenses_vendor_idx').on(t.vendorId), index('expenses_category_idx').on(t.categoryId)]
);

export const payments = pgTable('payments', {
  id: id(),
  vendorId: uuid('vendor_id')
    .notNull()
    .references(() => vendors.id),
  title: text('title').notNull(),
  amount: money('amount').notNull(),
  paidOn: date('paid_on', { mode: 'string' }),
  method: text('method'),
  notes: notes(),
  ...removable(),
});

/** Staff costs by headcount: the row with the highest `minGuests` not above the count applies. */
export const priceTiers = pgTable(
  'price_tiers',
  {
    id: id(),
    rule: text('rule', { enum: PRICING_RULES }).notNull(),
    minGuests: integer('min_guests').notNull(),
    amount: money('amount').notNull(),
    notes: notes(),
    ...removable(),
  },
  (t) => [
    uniqueIndex('price_tiers_rule_idx').on(t.rule, t.minGuests).where(sql`${t.removedAt} is null`),
  ]
);

/** The estimate's editable numbers, such as the 75% turnout. Keys live in `src/lib/budget/`. */
export const budgetAssumptions = pgTable('budget_assumptions', {
  key: text('key').primaryKey(),
  value: doublePrecision('value').notNull(),
  label: text('label').notNull(),
  notes: notes(),
  ...stamps(),
});

// ── Site text ───────────────────────────────────────────────────────────────

export const FRENCH_STATUSES = ['ready', 'check', 'needed'] as const;

/**
 * Text on the site that someone has edited. An entry with no row here still says
 * what `src/content/strings.ts` says; `src/lib/store/site-text.ts` adds the row.
 */
export const siteText = pgTable('site_text', {
  /** Its place in `strings.ts`, such as `france.faq.items.wifi.a`. */
  key: text('key').primaryKey(),
  en: text('en').notNull(),
  fr: text('fr').notNull(),
  /** `check`: not approved yet, or the English changed since. `needed`: still in English. */
  frenchStatus: text('french_status', { enum: FRENCH_STATUSES }).notNull().default('ready'),
  notes: notes(),
  ...stamps(),
});

// ── Planning ────────────────────────────────────────────────────────────────

export const planningPages = pgTable(
  'planning_pages',
  {
    id: id(),
    parentId: uuid('parent_id'),
    title: text('title').notNull(),
    /** Markdown. `notes` stays free for comments about the page. */
    body: text('body').notNull().default(''),
    sortOrder: integer('sort_order').notNull().default(0),
    notes: notes(),
    ...removable(),
  },
  (t) => [foreignKey({ columns: [t.parentId], foreignColumns: [t.id] })]
);

export const FILE_LINK_OWNERS = [
  'expenses',
  'vendors',
  'payments',
  'gifts',
  'events',
  'planning_pages',
] as const;

/** Where a file is in the shared iCloud Drive folder. The site never holds the file itself. */
export const fileLinks = pgTable(
  'file_links',
  {
    id: id(),
    ownerTable: text('owner_table', { enum: FILE_LINK_OWNERS }).notNull(),
    ownerId: uuid('owner_id').notNull(),
    name: text('name').notNull(),
    /** Relative to the Wedding Docs folder. */
    path: text('path'),
    url: text('url'),
    notes: notes(),
    ...removable(),
  },
  (t) => [
    index('file_links_owner_idx').on(t.ownerTable, t.ownerId),
    check('file_links_target', sql`${t.path} is not null or ${t.url} is not null`),
  ]
);

export const gifts = pgTable('gifts', {
  id: id(),
  name: text('name').notNull(),
  recordType: text('record_type'),
  source: text('source'),
  receivedDate: date('received_date', { mode: 'string' }),
  amount: money('amount'),
  deliveryStatus: text('delivery_status'),
  itemUrl: text('item_url'),
  /** Written by the guest. Treat as untrusted text. */
  guestNote: text('guest_note'),
  thankYouStatus: text('thank_you_status'),
  thankYouLanguage: text('thank_you_language'),
  acknowledgement: text('acknowledgement'),
  notes: notes(),
  ...removable(),
});

export const giftGuests = pgTable(
  'gift_guests',
  {
    giftId: uuid('gift_id')
      .notNull()
      .references(() => gifts.id),
    guestId: uuid('guest_id')
      .notNull()
      .references(() => guests.id),
    notes: notes(),
    ...removable(),
  },
  (t) => [primaryKey({ columns: [t.giftId, t.guestId] }), index('gift_guests_guest_idx').on(t.guestId)]
);

export const seatingTables = pgTable('seating_tables', {
  id: id(),
  wedding: wedding('wedding'),
  name: text('name').notNull(),
  capacity: integer('capacity'),
  sortOrder: integer('sort_order').notNull().default(0),
  notes: notes(),
  ...removable(),
});

export const seats = pgTable(
  'seats',
  {
    id: id(),
    tableId: uuid('table_id')
      .notNull()
      .references(() => seatingTables.id),
    guestId: uuid('guest_id').references(() => guests.id),
    position: integer('position'),
    notes: notes(),
    ...removable(),
  },
  (t) => [index('seats_table_idx').on(t.tableId)]
);

// ── Sign-in for Sam and Margaux ─────────────────────────────────────────────
// Every token and code below is stored as a SHA-256 hash, never as issued.

/** `owner` is Sam and Margaux. `viewer` may only connect an app that reads guests and RSVPs. */
export const ROLES = ['owner', 'viewer'] as const;

/** Everyone with a passkey. **Not everyone here is an admin**: check `role`. */
export const admins = pgTable(
  'admins',
  {
    id: id(),
    name: text('name').notNull(),
    /** The least by default, so a row added carelessly opens nothing. */
    role: text('role', { enum: ROLES }).notNull().default('viewer'),
    /** Their own guest row, so signing in can also issue the guest cookie. */
    guestId: uuid('guest_id').references(() => guests.id),
    /** Random WebAuthn user handle. */
    webauthnUserId: bytea('webauthn_user_id').notNull(),
    ...stamps(),
    disabledAt: at('disabled_at'),
  },
  (t) => [
    uniqueIndex('admins_guest_idx').on(t.guestId),
    check('admins_role', sql`${t.role} in ('owner', 'viewer')`),
    check('admins_viewer_is_a_guest', sql`${t.role} = 'owner' or ${t.guestId} is not null`),
  ]
);

export const passkeys = pgTable(
  'passkeys',
  {
    /** The credential ID, base64url. */
    id: text('id').primaryKey(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => admins.id),
    /** Passkeys only work on the hostname they were made on. */
    rpId: text('rp_id').notNull(),
    publicKey: bytea('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: textList('transports'),
    deviceType: text('device_type'),
    backedUp: boolean('backed_up').notNull().default(false),
    label: text('label').notNull().default(''),
    createdAt: at('created_at').notNull().defaultNow(),
    lastUsedAt: at('last_used_at'),
    revokedAt: at('revoked_at'),
  },
  (t) => [index('passkeys_admin_idx').on(t.adminId)]
);

/** One-time links that can add a passkey and nothing else. */
export const adminEnrollments = pgTable('admin_enrollments', {
  id: id(),
  tokenHash: text('token_hash').notNull().unique(),
  adminId: uuid('admin_id')
    .notNull()
    .references(() => admins.id),
  /** Null when the local script made it. */
  createdByAdminId: uuid('created_by_admin_id').references(() => admins.id),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  usedAt: at('used_at'),
});

export const webauthnChallenges = pgTable('webauthn_challenges', {
  id: id(),
  challenge: text('challenge').notNull().unique(),
  purpose: text('purpose', { enum: ['sign-in', 'enroll', 'confirm'] }).notNull(),
  adminId: uuid('admin_id').references(() => admins.id),
  /** For `confirm`: exactly what is being approved, so an approval can't be reused. */
  subject: text('subject'),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  usedAt: at('used_at'),
});

export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: id(),
    tokenHash: text('token_hash').notNull().unique(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => admins.id),
    passkeyId: text('passkey_id').references(() => passkeys.id),
    userAgent: text('user_agent'),
    createdAt: at('created_at').notNull().defaultNow(),
    lastSeenAt: at('last_seen_at').notNull().defaultNow(),
    /** Last time the passkey itself was used. Sensitive actions need a recent one. */
    verifiedAt: at('verified_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
    revokedAt: at('revoked_at'),
  },
  (t) => [index('admin_sessions_admin_idx').on(t.adminId)]
);

export const oauthClients = pgTable('oauth_clients', {
  /** An issued ID (DCR), or the client's metadata URL (CIMD). */
  id: text('id').primaryKey(),
  registration: text('registration', { enum: ['dcr', 'cimd'] }).notNull(),
  name: text('name').notNull(),
  app: text('app', { enum: ['claude', 'chatgpt'] }).notNull(),
  redirectUris: textList('redirect_uris'),
  createdAt: at('created_at').notNull().defaultNow(),
  revokedAt: at('revoked_at'),
});

/** One person's approval of one app. Revoking it ends every token under it. */
export const oauthGrants = pgTable('oauth_grants', {
  id: id(),
  clientId: text('client_id')
    .notNull()
    .references(() => oauthClients.id),
  adminId: uuid('admin_id')
    .notNull()
    .references(() => admins.id),
  scopes: textList('scopes'),
  resource: text('resource').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  lastUsedAt: at('last_used_at'),
  revokedAt: at('revoked_at'),
});

export const oauthTokens = pgTable(
  'oauth_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => oauthGrants.id),
    kind: text('kind', { enum: ['code', 'access', 'refresh'] }).notNull(),
    /** Codes only. */
    codeChallenge: text('code_challenge'),
    redirectUri: text('redirect_uri'),
    createdAt: at('created_at').notNull().defaultNow(),
    expiresAt: at('expires_at').notNull(),
    /** A used code or refresh token presented again revokes the whole grant. */
    usedAt: at('used_at'),
  },
  (t) => [
    index('oauth_tokens_grant_idx').on(t.grantId),
    check(
      'oauth_tokens_code',
      sql`${t.kind} <> 'code' or (${t.codeChallenge} is not null and ${t.redirectUri} is not null)`
    ),
  ]
);

// ── Guest email ─────────────────────────────────────────────────────────────

export const emailDrafts = pgTable('email_drafts', {
  id: id(),
  /** Only people invited to this wedding, at the moment of sending, get it. */
  wedding: wedding('wedding').notNull(),
  /** What it is written in. Sets the greeting. */
  language: text('language', { enum: ['en', 'fr'] }).notNull().default('en'),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  recipientGuestIds: uuid('recipient_guest_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  /** Hash of wedding, language, subject, body and recipients. A test or approval counts only for this exact hash. */
  contentHash: text('content_hash').notNull(),
  testedHash: text('tested_hash'),
  testedAt: at('tested_at'),
  approvedHash: text('approved_hash'),
  approvedAt: at('approved_at'),
  approvedByAdminId: uuid('approved_by_admin_id').references(() => admins.id),
  sendStartedAt: at('send_started_at'),
  sendFinishedAt: at('send_finished_at'),
  createdByAdminId: uuid('created_by_admin_id').references(() => admins.id),
  channel: channel('channel').notNull(),
  ...removable(),
});

/** One row per person per draft, so a retry can never email anyone twice. */
export const emailSends = pgTable(
  'email_sends',
  {
    draftId: uuid('draft_id')
      .notNull()
      .references(() => emailDrafts.id),
    guestId: uuid('guest_id')
      .notNull()
      .references(() => guests.id),
    status: text('status', { enum: ['pending', 'sent', 'failed', 'no-email'] }).notNull(),
    resendId: text('resend_id'),
    error: text('error'),
    ...stamps(),
  },
  (t) => [primaryKey({ columns: [t.draftId, t.guestId] })]
);

// ── History ─────────────────────────────────────────────────────────────────

/** Append-only; a trigger refuses updates and deletes. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: at('at').notNull().defaultNow(),
    channel: channel('channel').notNull(),
    adminId: uuid('admin_id'),
    guestId: uuid('guest_id'),
    /** Such as `guest.update`, `rsvp.reset`, `household.split`. */
    action: text('action').notNull(),
    tableName: text('table_name').notNull(),
    /** The primary key; for joined keys, the parts separated by `:`. */
    rowKey: text('row_key').notNull(),
    /** Only the columns that changed. `before` is null when the row was created. */
    before: jsonb('before').$type<Record<string, unknown> | null>(),
    after: jsonb('after').$type<Record<string, unknown> | null>(),
    /** Everything changed by one action shares a batch, and is undone together. */
    batchId: uuid('batch_id').notNull(),
    undoesBatchId: uuid('undoes_batch_id'),
  },
  (t) => [
    index('audit_log_row_idx').on(t.tableName, t.rowKey),
    index('audit_log_batch_idx').on(t.batchId),
    index('audit_log_at_idx').on(t.at),
  ]
);

/** The preview half of a two-step change. `fingerprint` proves nothing moved since. */
export const pendingChanges = pgTable('pending_changes', {
  codeHash: text('code_hash').primaryKey(),
  adminId: uuid('admin_id')
    .notNull()
    .references(() => admins.id),
  channel: channel('channel').notNull(),
  action: text('action').notNull(),
  input: jsonb('input').$type<unknown>().notNull(),
  fingerprint: text('fingerprint').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  appliedAt: at('applied_at'),
});

/** Tables without a `notes` column, on purpose. Everything else must have one. */
export const NO_NOTES_TABLES = [
  'admins',
  'passkeys',
  'admin_enrollments',
  'webauthn_challenges',
  'admin_sessions',
  'oauth_clients',
  'oauth_grants',
  'oauth_tokens',
  'email_drafts',
  'email_sends',
  'audit_log',
  'pending_changes',
] as const;

// ── What the parents' apps can read ─────────────────────────────────────────

/**
 * The only things the viewers' database login can see (`scripts/sql/viewer-role.sql`).
 * Staff, test guests and removed guests are left out here, and a withdrawn invitation
 * looks exactly like one that was never sent. **Never add a gift, a note, a guest's
 * message or anything from the budget** except what a room costs.
 *
 * Postgres won't drop or retype a column one of these uses: change the view in the
 * same migration.
 */
export const viewerGuests = pgView('viewer_guests', {
  id: uuid('id').notNull(),
  householdId: uuid('household_id').notNull(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name').notNull(),
  invitationTitle: text('invitation_title').notNull(),
  aka: text('aka').array().notNull(),
  groups: text('groups').array().notNull(),
  isPlusOne: boolean('is_plus_one').notNull(),
  isChild: boolean('is_child').notNull(),
  isBaby: boolean('is_baby').notNull(),
  invitedNyc: boolean('invited_nyc').notNull(),
  invitedFrance: boolean('invited_france').notNull(),
  /** Marked as a no in Notion, with no reply for either wedding. Same rule as `declinedByHand`. */
  declinedByHand: boolean('declined_by_hand').notNull(),
  dietary: text('dietary'),
  email: text('email'),
  mailingAddress: text('mailing_address'),
  apartment: text('apartment'),
  country: text('country'),
  roomPaid: money('room_paid'),
  roomPaidOn: date('room_paid_on', { mode: 'string' }),
})
  .with({ securityBarrier: true })
  .as(sql`
    select g.id, g.household_id, g.first_name, g.last_name, g.invitation_title, g.aka, g.groups,
      g.is_plus_one, g.is_child, g.is_baby,
      g.invited_nyc and g.disabled_nyc_at is null as invited_nyc,
      g.invited_france and g.disabled_france_at is null as invited_france,
      coalesce(g.notion_rsvp_status = 'Declined', false)
        and not exists (select from rsvp_answers a where a.guest_id = g.id) as declined_by_hand,
      g.dietary, g.email, g.mailing_address, g.apartment, g.country,
      case when g.invited_france and g.disabled_france_at is null then g.room_paid end as room_paid,
      case when g.invited_france and g.disabled_france_at is null then g.room_paid_on end as room_paid_on
    from guests g
    where g.removed_at is null and not g.is_test and not g.is_staff`);

export const viewerAnswers = pgView('viewer_answers', {
  guestId: uuid('guest_id').notNull(),
  wedding: wedding('wedding').notNull(),
  attending: boolean('attending'),
  answeredAt: at('answered_at').notNull(),
  stayingFriday: boolean('staying_friday').notNull(),
  stayingSaturday: boolean('staying_saturday').notNull(),
  /** Coming, but hasn't said which nights. The same rule as `loadFacts` in `src/lib/budget/load.ts`. */
  nightsUnknown: boolean('nights_unknown').notNull(),
})
  .with({ securityBarrier: true })
  .as(sql`
    select a.guest_id, a.wedding, a.attending, a.answered_at, a.staying_friday, a.staying_saturday,
      not a.staying_friday and not a.staying_saturday
        and s.details ->> 'accommodation' is distinct from 'no'
        and not coalesce(s.payload @> jsonb_build_object('answers', jsonb_build_array(
          jsonb_build_object('guestId', a.guest_id, 'stayingFriday', false, 'stayingSaturday', false))), false) as nights_unknown
    from rsvp_answers a
    join rsvp_submissions s on s.id = a.submission_id
    join viewer_guests g on g.id = a.guest_id
    where case a.wedding when 'nyc' then g.invited_nyc else g.invited_france end`);

/** Cancelled events count too: they can be all that says someone is coming. `viewerEvents` never names one. */
export const viewerEventChoices = pgView('viewer_event_choices', {
  guestId: uuid('guest_id').notNull(),
  eventId: uuid('event_id').notNull(),
  wedding: wedding('wedding').notNull(),
})
  .with({ securityBarrier: true })
  .as(sql`
    select c.guest_id, c.event_id, e.wedding
    from rsvp_event_choices c
    join events e on e.id = c.event_id
    join viewer_guests g on g.id = c.guest_id
    where c.attending and e.removed_at is null
      and case e.wedding when 'nyc' then g.invited_nyc else g.invited_france end`);

export const viewerEvents = pgView('viewer_events', {
  id: uuid('id').notNull(),
  wedding: wedding('wedding').notNull(),
  type: text('type', { enum: ['Core', 'Optional'] }).notNull(),
  name: text('name').notNull(),
  date: date('date', { mode: 'string' }),
  time: text('time'),
})
  .with({ securityBarrier: true })
  .as(sql`
    select id, wedding, type, name, date, time from events
    where removed_at is null and show_on_website`);

/** The nights with beds, and what each costs a person. The price is the one set at `/admin/housing`. */
export const viewerNights = pgView('viewer_nights', {
  id: uuid('id').notNull(),
  wedding: wedding('wedding').notNull(),
  name: text('name').notNull(),
  date: date('date', { mode: 'string' }),
  bedCap: integer('bed_cap').notNull(),
  /** How many times the price is charged: once, or not at all on a free night. */
  charges: integer('charges').notNull(),
  /** Null if the price is missing. */
  price: doublePrecision('price'),
})
  .with({ securityBarrier: true })
  .as(sql`
    select d.id, d.wedding, d.name, d.date, d.bed_cap,
      (select count(*)::int from expenses x
        where x.day_id = d.id and x.removed_at is null and not x.excluded and x.pricing_rule = 'Per housed guest') as charges,
      (select value::double precision from budget_assumptions where key = 'nightlyRepayment') as price
    from days d
    where d.removed_at is null and d.bed_cap is not null`);
