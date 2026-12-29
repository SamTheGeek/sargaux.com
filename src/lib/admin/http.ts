/** Small request and response helpers shared by the admin and OAuth endpoints. */
import type { APIContext, APIRoute } from 'astro';
import { checkRateLimit, clientIp, rateLimitResponse } from '../rate-limit';
import { siteFor, type Site } from './site';

/** The parts of an API context, or of `Astro` in a page, that access checks need. */
export type AccessContext = Pick<APIContext, 'request' | 'url'> & {
  cookies: Pick<APIContext['cookies'], 'get' | 'set' | 'delete'>;
};

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

export const fail = (status: number, error: string, message?: string): Response =>
  json({ error, ...(message && { message }) }, status);

/** The body as text, or null when it is larger than `maxBytes`. */
export async function readText(source: Request | Response, maxBytes: number): Promise<string | null> {
  if (!source.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = source.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A JSON object, or null for anything else. */
export async function readJson(request: Request, maxBytes = 64 * 1024): Promise<Record<string, unknown> | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null;
  const text = await readText(request, maxBytes);
  try {
    const value: unknown = JSON.parse(text ?? '');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const WINDOW_MS = 15 * 60 * 1000;

/** A 429 once this address has made `limit` calls in 15 minutes, otherwise null. */
export function limited(request: Request, bucket: string, limit: number): Response | null {
  const result = checkRateLimit(`${bucket}:${clientIp(request)}`, limit, WINDOW_MS);
  return result.ok ? null : rateLimitResponse(result.retryAfterSec);
}

/**
 * The site, if the request came from one of its own pages. Stricter than the
 * middleware's form check: JSON counts too, and a missing Origin is refused.
 */
export function requireOwnPage({ request, url }: Pick<AccessContext, 'request' | 'url'>): Site | Response {
  const site = siteFor(url);
  if (!site) return fail(404, 'not_found');
  return request.headers.get('origin') === site.origin ? site : fail(403, 'wrong_origin');
}

/** Turns an unexpected error, such as a sleeping database, into a 503 that says nothing about it. */
export function guarded(route: APIRoute): APIRoute {
  return async (context) => {
    try {
      return await route(context);
    } catch (error) {
      console.error(`${context.url.pathname} failed:`, error);
      return fail(503, 'temporarily_unavailable', 'Something went wrong. Please try again.');
    }
  };
}
