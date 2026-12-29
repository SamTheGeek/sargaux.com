/** `/mcp`, for Claude and ChatGPT. Everything it does is in `src/lib/mcp/`. */
import type { APIRoute } from 'astro';
import { generateToken } from '../lib/calendar';
import { sendEmail } from '../lib/email';
import { generateAndStoreICSForGuest } from '../lib/ics-generator';
import { fail } from '../lib/admin/http';
import { handleMcp } from '../lib/mcp/server';
import { clearPages } from '../lib/page-cache';
import { postgresBackend } from '../lib/store';

const AT_ONCE = 10;

export const ALL: APIRoute = ({ request, cache }) => {
  // After a rollback the site reads Notion, so a change made here would be lost.
  if (!postgresBackend()) return fail(503, 'not_in_use', 'The wedding site is not using this database.');
  return handleMcp(request, {
    sendEmail,
    clearPages: () => clearPages(cache),
    async rebuildCalendars(guestIds) {
      // Moving an event can touch every guest coming to it.
      for (let i = 0; i < guestIds.length; i += AT_ONCE) {
        await Promise.all(
          guestIds.slice(i, i + AT_ONCE).map(async (id) => {
            await generateAndStoreICSForGuest(id);
            if (cache.enabled) await cache.invalidate({ path: `/api/calendar/${generateToken(id)}.ics` });
          })
        );
      }
    },
  });
};
