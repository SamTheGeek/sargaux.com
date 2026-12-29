/**
 * Works out which app is asking to connect. Two ways in, both public clients:
 *
 * - CIMD: the client ID is the address of a document the app publishes.
 * - DCR: the app registers first and gets an ID from us.
 *
 * Names in either are the caller's own claim, so nothing trusts or shows them.
 * The app is decided by the return address, which only the real app can receive.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { oauthClients } from '../../db/schema';
import { APP_NAMES, appForClientDocument, appForRedirect, type App } from './config';
import { fetchPublicJson } from './safe-fetch';

export interface Client {
  id: string;
  registration: 'cimd' | 'dcr';
  app: App;
  redirectUris: string[];
}

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;

/** Checks a client document against the CIMD draft. Null means refuse. */
export function clientFromDocument(url: string, document: unknown): Client | null {
  const app = appForClientDocument(url);
  if (!app || !document || typeof document !== 'object') return null;
  const doc = document as Record<string, unknown>;
  if (doc.client_id !== url) return null;
  if ('client_secret' in doc || 'client_secret_expires_at' in doc) return null;
  if ('jwks' in doc && 'jwks_uri' in doc) return null;

  // Read the list first, then the older single value. Neither means `none`.
  const methods =
    'token_endpoint_auth_methods_supported' in doc
      ? strings(doc.token_endpoint_auth_methods_supported)
      : [doc.token_endpoint_auth_method ?? 'none'];
  if (!methods?.includes('none') || methods.some((method) => String(method).startsWith('client_secret'))) return null;
  if ('grant_types' in doc && !strings(doc.grant_types)?.includes('authorization_code')) return null;
  if ('response_types' in doc && !strings(doc.response_types)?.includes('code')) return null;

  const redirectUris = strings(doc.redirect_uris)?.filter((uri) => appForRedirect(uri) === app) ?? [];
  return redirectUris.length ? { id: url, registration: 'cimd', app, redirectUris } : null;
}

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map<string, { client: Client; until: number }>();

/** The client for an ID, or null if it is unknown, revoked or not one of the two apps. */
export async function resolveClient(id: string, fetchJson = fetchPublicJson): Promise<Client | null> {
  if (!/^[\x21-\x7e]{1,2048}$/.test(id)) return null;
  const [stored] = await getDb().select().from(oauthClients).where(eq(oauthClients.id, id));
  if (stored?.revokedAt) return null;
  if (stored?.registration === 'dcr') {
    return { id, registration: 'dcr', app: stored.app, redirectUris: stored.redirectUris };
  }
  if (!appForClientDocument(id)) return null;

  const cached = cache.get(id);
  if (cached && cached.until > Date.now()) return cached.client;
  try {
    const client = clientFromDocument(id, await fetchJson(id));
    // Only good documents are remembered, and there are few enough addresses to keep a handful.
    if (client) {
      if (cache.size >= 20) cache.clear();
      cache.set(id, { client, until: Date.now() + CACHE_MS });
    }
    return client;
  } catch (error) {
    console.warn('Client document refused:', error instanceof Error ? error.message : error);
    return null;
  }
}

export type Registration =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata' };

/**
 * RFC 7591. Every return address must be a known one, all for the same app.
 * The same addresses always get the same ID, which the RFC allows and which
 * stops this open endpoint from filling the table: the ID holds no secret.
 */
export async function registerClient(metadata: Record<string, unknown>): Promise<Registration> {
  const redirectUris = [...new Set(strings(metadata.redirect_uris) ?? [])].sort();
  const app = redirectUris.length > 0 && redirectUris.length <= 5 ? appForRedirect(redirectUris[0]) : null;
  if (!app || !redirectUris.every((uri) => appForRedirect(uri) === app)) {
    return { ok: false, error: 'invalid_redirect_uri' };
  }
  const grants = metadata.grant_types === undefined ? ['authorization_code'] : strings(metadata.grant_types);
  const responses = metadata.response_types === undefined ? ['code'] : strings(metadata.response_types);
  if (!grants?.includes('authorization_code') || !responses?.includes('code')) {
    return { ok: false, error: 'invalid_client_metadata' };
  }

  const digest = createHash('sha256').update(JSON.stringify(redirectUris)).digest('base64url');
  const id = `${app}-${digest.slice(0, 32)}`;
  await getDb()
    .insert(oauthClients)
    .values({ id, registration: 'dcr', name: APP_NAMES[app], app, redirectUris })
    .onConflictDoNothing();
  return {
    ok: true,
    body: {
      client_id: id,
      client_name: APP_NAMES[app],
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}
