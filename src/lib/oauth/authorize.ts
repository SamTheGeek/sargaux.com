/** The approval step: check what an app is asking for, then record a yes or a no. */
import { getDb } from '../../db/client';
import { oauthClients, oauthGrants, oauthTokens } from '../../db/schema';
import { eq } from 'drizzle-orm';
import { logAccess } from '../admin/audit';
import type { Site } from '../admin/site';
import type { PersonSession } from '../store/contract';
import { hashToken, newToken } from '../admin/tokens';
import { resolveClient, type Client } from './clients';
import { ALL_SCOPES, APP_NAMES, CODE_SECONDS, VIEWER_SCOPES, appForRedirect, isMcpResource, mcpResource, type Scope } from './config';

export interface AuthorizeRequest {
  client: Client;
  redirectUri: string;
  scopes: Scope[];
  codeChallenge: string;
  state: string | null;
}

export type CheckedRequest =
  | { kind: 'ok'; request: AuthorizeRequest }
  /** The return address is good but the request isn't: send the app an error. */
  | { kind: 'redirect'; location: string }
  /** The app or its return address isn't one we know: never redirect, say so on the page. */
  | { kind: 'refuse'; message: string };

/** The answer to the app. `iss` is always there, so an app can't mistake us for another server. */
export function answerUrl(
  site: Site,
  redirectUri: string,
  state: string | null,
  answer: { code: string } | { error: string }
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(answer)) url.searchParams.set(key, value);
  if (state !== null) url.searchParams.set('state', state);
  url.searchParams.set('iss', site.origin);
  return url.href;
}

export async function checkAuthorizeRequest(
  site: Site,
  params: URLSearchParams,
  role: PersonSession['role'],
  resolve: (id: string) => Promise<Client | null> = resolveClient
): Promise<CheckedRequest> {
  if (new Set(params.keys()).size !== [...params.keys()].length) {
    return { kind: 'refuse', message: 'This request is malformed. Start again from the app.' };
  }
  const client = await resolve(params.get('client_id') ?? '');
  if (!client) {
    return { kind: 'refuse', message: 'Only Claude and ChatGPT can connect here, and this request isn’t from either.' };
  }
  const redirectUri = params.get('redirect_uri') ?? '';
  if (!client.redirectUris.includes(redirectUri) || appForRedirect(redirectUri) !== client.app) {
    return { kind: 'refuse', message: 'This request would send your approval to an address we don’t recognize.' };
  }

  const state = params.get('state');
  const error = (code: string): CheckedRequest => ({
    kind: 'redirect',
    location: answerUrl(site, redirectUri, state, { error: code }),
  });
  if (params.get('response_type') !== 'code') return error('unsupported_response_type');
  const codeChallenge = params.get('code_challenge') ?? '';
  if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return error('invalid_request');
  }
  if (!isMcpResource(site, params.get('resource') ?? '')) return error('invalid_target');

  const asked = params.get('scope')?.split(' ').filter(Boolean) ?? [];
  const scopes =
    role === 'viewer' ? VIEWER_SCOPES : asked.length ? ALL_SCOPES.filter((scope) => asked.includes(scope)) : ALL_SCOPES;
  if (scopes.length === 0) return error('invalid_scope');
  return { kind: 'ok', request: { client, redirectUri, scopes, codeChallenge, state } };
}

/** Records the approval and returns the address, with its one-time code, to send the browser to. */
export async function approve(site: Site, adminId: string, request: AuthorizeRequest): Promise<string> {
  const { client, redirectUri, scopes, codeChallenge, state } = request;
  const code = newToken();
  await getDb().transaction(async (tx) => {
    if (client.registration === 'cimd') {
      await tx
        .insert(oauthClients)
        .values({ ...client, name: APP_NAMES[client.app] })
        .onConflictDoUpdate({ target: oauthClients.id, set: { redirectUris: client.redirectUris } });
    }
    const [stored] = await tx
      .select({ revokedAt: oauthClients.revokedAt })
      .from(oauthClients)
      .where(eq(oauthClients.id, client.id));
    if (!stored || stored.revokedAt) throw new Error('This app is no longer allowed to connect');
    const [grant] = await tx
      .insert(oauthGrants)
      .values({ clientId: client.id, adminId, scopes, resource: mcpResource(site) })
      .returning({ id: oauthGrants.id });
    await tx.insert(oauthTokens).values({
      kind: 'code',
      tokenHash: hashToken(code),
      grantId: grant.id,
      codeChallenge,
      redirectUri,
      expiresAt: new Date(Date.now() + CODE_SECONDS * 1000),
    });
    await logAccess(tx, {
      action: 'access.app-connected',
      adminId,
      table: 'oauth_grants',
      rowKey: grant.id,
      detail: { app: APP_NAMES[client.app], scopes },
    });
  });
  return answerUrl(site, redirectUri, state, { code });
}
