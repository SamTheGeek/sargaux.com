/**
 * Where the site reads and writes guests, RSVPs and events.
 *
 * Import from here, never from `../notion` or `./postgres` directly, so
 * `features.global.postgresBackend` can switch the whole site at once. Turning
 * it off is the rollback: every call then goes to Notion exactly as before.
 */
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
/** `actor` is the signed-in guest unless given. Notion keeps no history, so it ignores it. */
export const submitRSVP = (id: string, submission: RSVPSubmission, actor?: Actor): Promise<RSVPResponse> =>
  postgresBackend() ? postgres.submitRSVP(id, submission, actor) : notion.submitRSVP(id, submission);
export const getLatestRSVP: GuestStore['getLatestRSVP'] = (id, event) => backend().getLatestRSVP(id, event);
export const getLatestRSVPForParty: GuestStore['getLatestRSVPForParty'] = (ids, event) =>
  backend().getLatestRSVPForParty(ids, event);
export const fetchAllLatestRSVPs: GuestStore['fetchAllLatestRSVPs'] = () => backend().fetchAllLatestRSVPs();
export const deleteRSVP: GuestStore['deleteRSVP'] = (id, event) => backend().deleteRSVP(id, event);

/**
 * The people on one RSVP form. On Postgres this leaves out anyone whose
 * invitation to that wedding was disabled. Notion can't disable, so it is the
 * whole household.
 */
export const getRsvpParty = (id: string, wedding: Wedding): Promise<GuestRecord[]> =>
  postgresBackend() ? postgres.getRsvpParty(id, wedding) : notion.getGuestParty(id);
