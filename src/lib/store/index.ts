/**
 * Where the site reads and writes guests, RSVPs and events.
 *
 * Import from here, never from `../notion` directly, so
 * `features.global.postgresBackend` can switch the whole site at once.
 */
import * as notion from '../notion';
import type { GuestStore } from './contract';

// Until the Postgres store exists, everything still goes to Notion.
export const store: GuestStore = notion;
