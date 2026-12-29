import type { APIRoute } from 'astro';
import { postgresBackend } from '../../../lib/store';
import { checkBlobStoreHealth } from '../../../lib/ics-store';

/**
 * Calendar subsystem health check.
 * Returns only `{ ok: boolean }` — no secret/config flags (recon hardening).
 */
export const GET: APIRoute = async () => {
  const hasSecret = !!process.env.CALENDAR_HMAC_SECRET;
  const hasBackend = !!(postgresBackend() ? process.env.DATABASE_URL : process.env.NOTION_API_KEY);
  const blobsOk = await checkBlobStoreHealth();

  const ok = hasSecret && hasBackend && blobsOk;
  return new Response(JSON.stringify({ ok }), {
    status: ok ? 200 : 503,
    headers: { 'Content-Type': 'application/json' },
  });
};
