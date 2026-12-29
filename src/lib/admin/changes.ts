/** What every endpoint that changes wedding data does around the change itself. */
import type { APIContext } from 'astro';
import { generateToken } from '../calendar';
import { generateAndStoreICSForGuest } from '../ics-generator';
import type { Actor, AdminSession, ChangePreview, ChangeResult } from '../store/contract';
import { InvalidChangeError, StaleChangeError } from '../store/errors';
import { postgresBackend } from '../store/flags';
import { json } from './http';
import { say } from './history';
import { fieldLabel, type ScreenTable } from './tables';

export const actorFor = (admin: AdminSession): Actor => ({ channel: 'admin', adminId: admin.adminId });

const AT_ONCE = 10;
const CALENDARS_LATE = 'Saved, but some calendars could not be updated now. They catch up with the next scheduled refresh.';

/**
 * Rebuilds these guests' calendar files and drops the cached copies, as a website
 * RSVP does. The change is already saved, so trouble here is a warning.
 *
 * Until the site reads Postgres, its calendars come from Notion and nothing here
 * could have changed them.
 */
async function refreshCalendars(guestIds: string[], cache: APIContext['cache'] | undefined): Promise<string[]> {
  if (!postgresBackend()) return [];
  let failed = false;
  for (let start = 0; start < guestIds.length; start += AT_ONCE) {
    const results = await Promise.allSettled(
      guestIds.slice(start, start + AT_ONCE).map(async (id) => {
        await generateAndStoreICSForGuest(id);
        if (cache?.enabled) await cache.invalidate({ path: `/api/calendar/${generateToken(id)}.ics` });
      })
    );
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      failed = true;
      console.error('Calendar refresh after an admin change failed:', result.reason);
    }
  }
  return failed ? [CALENDARS_LATE] : [];
}

/** The France details page states the room price and is cached for an hour. If this fails, it catches up then. */
async function refreshRoomPrice(cache: APIContext['cache'] | undefined): Promise<void> {
  if (!postgresBackend() || !cache?.enabled) return;
  await cache.invalidate({ path: '/france/details' }).catch((error) => console.error('Room price refresh failed:', error));
}

/** A preview as the confirmation window shows it. */
export interface Question {
  summary: string;
  warnings: string[];
  lines: { label: string; before: string; after: string }[];
  /** Send it back to go ahead. */
  code: string;
}

/** One side of a preview row in words. Empty when the summary already says it. */
function tell(table: string, value: unknown): string {
  if (table === 'rsvp_answers' && typeof value !== 'string') {
    const answer = value as { attending: boolean | null; events?: string[]; stayingFriday?: boolean; stayingSaturday?: boolean } | null;
    if (!answer || answer.attending === null) return 'no reply';
    if (!answer.attending) return 'not coming';
    const nights = [answer.stayingFriday && 'Friday', answer.stayingSaturday && 'Saturday'].filter(Boolean).join(' and ');
    return ['coming', answer.events?.length && `to ${answer.events.join(', ')}`, nights && `staying ${nights}`].filter(Boolean).join(' ');
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    if ('householdId' in value || 'removed' in value) return '';
    return Object.entries(value).map(([name, state]) => `${name}: ${say(state)}`).join(', ');
  }
  return say(value);
}

export const toQuestion = ({ summary, warnings, rows, fingerprint }: ChangePreview): Question => ({
  summary,
  warnings,
  lines: rows.map(({ table, label, before, after }) => ({ label, before: tell(table, before), after: tell(table, after) })),
  code: fingerprint,
});

export interface Changed {
  batchId: string;
  warnings: string[];
  /** The new row's ID, after adding one. */
  id?: string;
}

/** Runs one change and answers with what happened, or why it was refused, in words. */
export async function respondToChange(
  context: Pick<APIContext, 'cache'>,
  change: () => Promise<ChangeResult & { id?: string }>,
  table?: ScreenTable
): Promise<Response> {
  return explained(async () => {
    const { batchId, warnings, calendarGuestIds, id } = await change();
    const late = await refreshCalendars(calendarGuestIds, context.cache);
    if (table === 'budgetAssumptions') await refreshRoomPrice(context.cache);
    return json({ batchId, warnings: [...warnings, ...late], ...(id && { id }) } satisfies Changed);
  }, table);
}

/** Turns the store's two kinds of refusal into answers a person can act on. */
export async function explained(work: () => Promise<Response>, table?: ScreenTable): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StaleChangeError) return json({ error: 'stale', message: error.message }, 409);
    if (error instanceof InvalidChangeError) {
      // The store names columns; people know the labels on the form.
      const message = error.message.replace(/^"(\w+)"/, (written, column) => {
        const label = table && fieldLabel(table, column);
        return label ? `“${label}”` : written;
      });
      return json({ error: 'invalid', message }, 400);
    }
    throw error;
  }
}
