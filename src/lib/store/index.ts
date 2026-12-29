/**
 * Where the site reads and writes guests, RSVPs and events.
 *
 * Import from here, never from `../notion` or `./postgres` directly, so
 * `features.global.postgresBackend` can switch the whole site at once. Turning
 * it off is the rollback: every call then goes to Notion exactly as before.
 */
import savedText from '../../content/saved-text.json' with { type: 'json' };
import { withSaved, type SavedText } from '../../content/site-text';
import type { SiteStrings } from '../../content/strings';
import { DEFAULT_ASSUMPTIONS } from '../budget/assumptions';
import type { GuestRecord, RSVPResponse, RSVPSubmission } from '../../types';
import * as notion from '../notion';
import type { Actor, GuestStore, Wedding } from './contract';
import { postgresBackend } from './flags';
import * as postgres from './postgres';

export { HOUSEHOLD_CHANGED_MESSAGE, InvalidChangeError, StaleChangeError } from './errors';
export { postgresBackend } from './flags';

const backend = (): GuestStore => (postgresBackend() ? postgres : notion);

export const fetchAllGuests: GuestStore['fetchAllGuests'] = () => backend().fetchAllGuests();
export const clearGuestCache: GuestStore['clearGuestCache'] = () => backend().clearGuestCache();
export const getGuestById: GuestStore['getGuestById'] = (id) => backend().getGuestById(id);
export const getGuestByIdUncached: GuestStore['getGuestByIdUncached'] = (id) => backend().getGuestByIdUncached(id);
export const findGuestsByName: GuestStore['findGuestsByName'] = (name) => backend().findGuestsByName(name);
export const findHouseholdByEnvelopeName: GuestStore['findHouseholdByEnvelopeName'] = (name) =>
  backend().findHouseholdByEnvelopeName(name);
export const getGuestParty: GuestStore['getGuestParty'] = (id) => backend().getGuestParty(id);
export const updateGuestEmail = (id: string, email: string | null, actor?: Actor): Promise<void> =>
  postgresBackend() ? postgres.updateGuestEmail(id, email, actor) : notion.updateGuestEmail(id, email);
export const markInviteSent: GuestStore['markInviteSent'] = (id, event) => backend().markInviteSent(id, event);
export const getEventCatalog: GuestStore['getEventCatalog'] = (wedding) => backend().getEventCatalog(wedding);
export const getGuestEvents: GuestStore['getGuestEvents'] = (id) => backend().getGuestEvents(id);
export const getAttendingEvents: GuestStore['getAttendingEvents'] = (id, justSubmitted) =>
  backend().getAttendingEvents(id, justSubmitted);
export const clearEventCache: GuestStore['clearEventCache'] = () => backend().clearEventCache();
/**
 * `actor` is the signed-in guest unless given. Notion keeps no history, so it ignores it.
 * `emails` are changed addresses in the household. Postgres saves them with the reply or not at all.
 */
export const submitRSVP = async (
  id: string,
  submission: RSVPSubmission,
  actor?: Actor,
  emails: ReadonlyMap<string, string | null> = new Map()
): Promise<RSVPResponse> => {
  if (postgresBackend()) return postgres.submitRSVP(id, submission, actor, emails);
  await Promise.all([...emails].map(([guestId, email]) => notion.updateGuestEmail(guestId, email)));
  return notion.submitRSVP(id, submission);
};
export const getLatestRSVP: GuestStore['getLatestRSVP'] = (id, event) => backend().getLatestRSVP(id, event);
export const getLatestRSVPForParty: GuestStore['getLatestRSVPForParty'] = (ids, event) =>
  backend().getLatestRSVPForParty(ids, event);
export const fetchAllLatestRSVPs: GuestStore['fetchAllLatestRSVPs'] = () => backend().fetchAllLatestRSVPs();
export const deleteRSVP: GuestStore['deleteRSVP'] = (id, event) => backend().deleteRSVP(id, event);

/**
 * The people on one RSVP form. On Postgres, only those invited to that wedding.
 * On Notion, the whole household, as the site always did.
 */
export const getRsvpParty = (id: string, wedding: Wedding): Promise<GuestRecord[]> =>
  postgresBackend() ? postgres.getRsvpParty(id, wedding) : notion.getGuestParty(id);

/** What a person pays for a night at the Village, in euros. Notion has nowhere to change it. */
export const getNightlyRoomPrice = async (): Promise<number> =>
  postgresBackend() ? postgres.getNightlyRoomPrice() : DEFAULT_ASSUMPTIONS.nightlyRepayment;

/** Used on Notion, and when the database can't be read: the text as last exported by `scripts/export-site-text.ts`. */
export const exportedText = (): SiteStrings => withSaved(savedText as SavedText);

/** The site's text as edited in /admin. Pages get it from `Astro.locals.strings`. */
export const getSiteText = async (): Promise<SiteStrings> =>
  postgresBackend() ? withSaved(await postgres.getSavedText()) : exportedText();

/** The same outside a page, where a problem reading it must not stop what is being done. */
export const getSiteTextOrExported = (): Promise<SiteStrings> =>
  getSiteText().catch((error: unknown) => {
    console.error('Could not read the site text, so the exported copy is used:', error);
    return exportedText();
  });
