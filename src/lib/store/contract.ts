/**
 * What the data layer promises. Agreed before anything is built on it, so the
 * site, the admin area, the MCP server and the importer can be written at the
 * same time. Change it only together with every user of it.
 *
 * Types only: no runtime code, no database imports.
 */
import type { EventRecord, GuestRecord, RSVPResponse, RSVPSubmission } from '../../types';

export type Wedding = 'nyc' | 'france';
export type Channel = 'website' | 'admin' | 'claude' | 'chatgpt' | 'script' | 'import';

/** Who is making a change. Every write takes one, and it ends up in the audit log. */
export interface Actor {
  channel: Channel;
  adminId?: string;
  guestId?: string;
}

/**
 * What the guest site needs. Implemented twice: by `notion.ts` as it is today,
 * and by `store/postgres.ts`. `store/index.ts` exports these by name and picks
 * one with `features.global.postgresBackend`, so callers only change an import.
 *
 * Both must return the same answers for the same data. In particular:
 * - `relatedGuestIds` lists the other members of the household.
 * - `eventInvitations` leaves out a wedding whose invitation is disabled.
 * - Removed guests are never returned.
 * - `getGuestParty` includes the guest, and returns [] for an unknown ID.
 */
export interface GuestStore {
  fetchAllGuests(): Promise<GuestRecord[]>;
  clearGuestCache(): Promise<void>;
  getGuestById(guestId: string): Promise<GuestRecord | null>;
  getGuestByIdUncached(guestId: string): Promise<GuestRecord | null>;
  findGuestsByName(name: string): Promise<GuestRecord[]>;
  findHouseholdByEnvelopeName(name: string): Promise<GuestRecord[] | null>;
  getGuestParty(guestId: string): Promise<GuestRecord[]>;
  updateGuestEmail(guestId: string, email: string | null): Promise<void>;
  markInviteSent(guestId: string, event: Wedding): Promise<void>;
  getEventCatalog(wedding: Wedding): Promise<EventRecord[]>;
  getGuestEvents(guestId: string): Promise<EventRecord[]>;
  /** Pass the response just saved so a stale read can't rebuild the old calendar. */
  getAttendingEvents(guestId: string, justSubmitted?: RSVPResponse): Promise<EventRecord[]>;
  clearEventCache(): void;
  submitRSVP(guestId: string, submission: RSVPSubmission): Promise<RSVPResponse>;
  getLatestRSVP(guestId: string, event: Wedding): Promise<RSVPResponse | null>;
  getLatestRSVPForParty(guestIds: string[], event: Wedding): Promise<RSVPResponse | null>;
  fetchAllLatestRSVPs(): Promise<Map<string, RSVPResponse[]>>;
  /** Test clean-up. On Postgres this is a reset, not a deletion. */
  deleteRSVP(guestId: string, event: Wedding): Promise<boolean>;
}

/** The result of every admin change. `batchId` is what `undo` takes. */
export interface ChangeResult {
  batchId: string;
  /** Plain sentences for a person, such as "NYC RSVPs are closed, so they can't reply again." */
  warnings: string[];
  /** Guests whose calendar file must be rebuilt. The caller does it after the commit. */
  calendarGuestIds: string[];
  /** Cached pages show something that changed. The caller clears them after the commit (`page-cache.ts`). */
  pagesStale: boolean;
}

/** The new first envelope line for each side. Both can be edited. */
export interface SplitChoices {
  kind: 'split';
  stayingLine: string;
  leavingLine: string;
}

export interface MergeChoices {
  kind: 'merge';
  /** What each household has now, without repeats. */
  oldLines: { line: string; household: string }[];
  /** Worked out for everyone together. Null when nobody has a name. */
  newLine: string | null;
  /** Only when they differ. One must be chosen. */
  addresses: { householdId: string; household: string; address: string }[];
}

/** What a change would do, before it is applied. */
export interface ChangePreview {
  summary: string;
  rows: {
    table: string;
    key: string;
    label: string;
    before: unknown;
    after: unknown;
    /** Also asked in `choices`, so a screen that shows those leaves this row out. */
    asked?: true;
  }[];
  warnings: string[];
  /** Asked in the same window. Splitting and merging work without an answer, except between two addresses. */
  choices?: SplitChoices | MergeChoices;
  /** Hash of every row the change depends on. Applying fails if it no longer matches. */
  fingerprint: string;
}

/** One person's answer, as told to Sam or Margaux. */
export interface RecordedAnswer {
  guestId: string;
  attending: boolean;
  /** Left out = every Core event of that wedding. */
  eventIds?: string[];
  stayingFriday?: boolean;
  stayingSaturday?: boolean;
}

export type GuestActionInput =
  /**
   * A reply given in person, by phone, by text and so on. Unlike the website
   * form it may cover only part of a household: the others stay "not replied".
   * It works when online RSVPs are closed, sends no email, and pre-fills the
   * form, so a guest who later replies online simply replaces it.
   */
  | {
      action: 'rsvp.record';
      wedding: Wedding;
      answers: RecordedAnswer[];
      receivedVia: 'in person' | 'phone' | 'text' | 'email' | 'mail' | 'other';
      /** YYYY-MM-DD, when it wasn't today. */
      receivedOn?: string;
      /** For Sam and Margaux only. Goes in the submission's `notes`. */
      note?: string;
    }
  /** Which nights people already coming to France sleep at the Village. The rest of their answer stays. */
  | { action: 'rsvp.nights'; nights: { guestId: string; stayingFriday: boolean; stayingSaturday: boolean }[] }
  | { action: 'rsvp.reset'; guestIds: string[]; wedding: Wedding }
  /** `guestIds` move out together into one new household. */
  | {
      action: 'household.split';
      householdId: string;
      guestIds: string[];
      label?: string;
      /** For new envelopes. Left out = worked out from who is in each household. */
      stayingLine?: string;
      leavingLine?: string;
    }
  /** Everyone moves into `intoHouseholdId`. */
  | {
      action: 'household.merge';
      intoHouseholdId: string;
      householdIds: string[];
      /** One of the lines the preview offers. Left out = the newly worked out one. */
      envelopeLine?: string;
      /** The household whose address to keep. Needed when they have different ones. */
      addressFrom?: string;
    }
  | { action: 'guest.disable'; guestIds: string[]; weddings: Wedding[] }
  /** Restores a withdrawn invitation, or invites someone who never had one. */
  | { action: 'guest.enable'; guestIds: string[]; weddings: Wedding[] };

/**
 * The guest actions, shared by `/admin` and MCP. Each runs in one transaction,
 * writes the audit log in that transaction, and clears the guest cache after it.
 */
export interface GuestActions {
  preview(input: GuestActionInput): Promise<ChangePreview>;
  /** Pass the preview's fingerprint to refuse if anything has changed since. */
  apply(input: GuestActionInput, actor: Actor, fingerprint?: string): Promise<ChangeResult>;
  /** Refuses when a row has changed again since the batch. Undoing an undo is allowed. */
  undo(batchId: string, actor: Actor): Promise<ChangeResult>;
}

/** Tables the generic list-and-edit screens and MCP tools may change. */
export type EditableTable =
  | 'guests'
  | 'households'
  | 'events'
  | 'days'
  | 'budgetCategories'
  | 'expenses'
  | 'vendors'
  | 'payments'
  | 'priceTiers'
  | 'budgetAssumptions'
  | 'siteText'
  | 'planningPages'
  | 'fileLinks'
  | 'gifts'
  | 'seatingTables'
  | 'seats';

export interface RowEdit {
  id: string;
  values: Record<string, unknown>;
  expectedUpdatedAt?: Date;
}

/**
 * Create, edit and hide rows. `store/records.ts` owns the list of columns each
 * table allows; household membership, invitations and RSVP answers are never
 * editable here, only through `GuestActions` and `submitRSVP`.
 */
export interface RecordStore {
  create(table: EditableTable, values: Record<string, unknown>, actor: Actor): Promise<ChangeResult & { id: string }>;
  /** `expectedUpdatedAt` stops one person overwriting another's edit. */
  update(
    table: EditableTable,
    id: string,
    values: Record<string, unknown>,
    actor: Actor,
    expectedUpdatedAt?: Date
  ): Promise<ChangeResult>;
  updateMany(
    table: EditableTable,
    ids: string[],
    values: Record<string, unknown>,
    actor: Actor
  ): Promise<ChangeResult>;
  /** Different values for each row, saved together and undone together. */
  updateEach(table: EditableTable, edits: RowEdit[], actor: Actor): Promise<ChangeResult>;
  /** Sets `removedAt`. */
  remove(table: EditableTable, id: string, actor: Actor): Promise<ChangeResult>;
  restore(table: EditableTable, id: string, actor: Actor): Promise<ChangeResult>;
}

/** Thrown when the data moved between a preview or page load and the change. */
export interface StaleChange extends Error {
  name: 'StaleChangeError';
}

/** A signed-in admin, from `src/lib/admin/session.ts`. Never derived from the guest cookie. */
/** Anyone signed in with a passkey. Only an `owner` is an admin. */
export interface PersonSession {
  sessionId: string;
  adminId: string;
  name: string;
  guestId: string | null;
  /** When the passkey itself was last used. */
  verifiedAt: Date;
  role: 'owner' | 'viewer';
}

/** Sam or Margaux. Taking this type is how a function says a viewer may not call it. */
export interface AdminSession extends PersonSession {
  role: 'owner';
}
