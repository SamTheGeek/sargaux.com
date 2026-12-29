/**
 * Trading codes and refresh tokens for access tokens, and taking them back.
 *
 * Every exchange locks its grant first, so two at once are handled one after
 * the other. A code or refresh token works once. Showing one again means it was
 * copied, and there is no telling which holder is the real app, so the whole
 * connection ends and the person has to approve it again.
 */
import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { getDb, type Tx } from '../../db/client';
import { admins, oauthClients, oauthGrants, oauthTokens } from '../../db/schema';
import type { Site } from '../admin/site';
import { hashToken, isTokenShaped, newToken } from '../admin/tokens';
import { timingSafeEqualString } from '../hmac';
import { ACCESS_SECONDS, REFRESH_SECONDS, VIEWER_SCOPES, isMcpResource, mcpResource } from './config';

export type TokenError =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unsupported_grant_type';

export type TokenResult =
  | {
      ok: true;
      body: { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string };
    }
  | { ok: false; error: TokenError };

const refuse = (error: TokenError): TokenResult => ({ ok: false, error });

const revokeGrant = (tx: Tx, id: string) =>
  tx
    .update(oauthGrants)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthGrants.id, id), isNull(oauthGrants.revokedAt)));

export async function exchangeToken(site: Site, form: URLSearchParams): Promise<TokenResult> {
  if (new Set(form.keys()).size !== [...form.keys()].length) return refuse('invalid_request');
  const grantType = form.get('grant_type');
  if (!grantType) return refuse('invalid_request');
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') return refuse('unsupported_grant_type');
  const kind = grantType === 'authorization_code' ? 'code' : 'refresh';

  // We issue no secrets, so an app sending one is not talking about us.
  if (form.get('client_secret') || form.get('client_assertion')) return refuse('invalid_client');
  const clientId = form.get('client_id');
  const secret = form.get(kind === 'code' ? 'code' : 'refresh_token');
  const verifier = form.get('code_verifier') ?? '';
  if (!clientId || !secret) return refuse('invalid_request');
  if (kind === 'code' && !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return refuse('invalid_request');
  const resource = form.get('resource');
  if (resource !== null && !isMcpResource(site, resource)) return refuse('invalid_target');
  if (!isTokenShaped(secret)) return refuse('invalid_grant');
  const tokenHash = hashToken(secret);

  return getDb().transaction(async (tx) => {
    const [found] = await tx
      .select({ grantId: oauthTokens.grantId })
      .from(oauthTokens)
      .where(and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.kind, kind)));
    if (!found) return refuse('invalid_grant');
    await tx.select({ id: oauthGrants.id }).from(oauthGrants).where(eq(oauthGrants.id, found.grantId)).for('update');

    // Read again now that nobody else can be using it.
    const [row] = await tx
      .select({ token: oauthTokens, grant: oauthGrants, client: oauthClients, admin: admins })
      .from(oauthTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
      .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
      .innerJoin(admins, eq(admins.id, oauthGrants.adminId))
      .where(eq(oauthTokens.tokenHash, tokenHash));
    const { token, grant, client, admin } = row;
    const now = new Date();
    if (grant.revokedAt || client.revokedAt || admin.disabledAt) return refuse('invalid_grant');
    if (token.usedAt) {
      console.warn(`OAuth ${kind} used twice. Ending connection ${grant.id}.`);
      await revokeGrant(tx, grant.id);
      return refuse('invalid_grant');
    }
    if (token.expiresAt <= now) return refuse('invalid_grant');

    // The right secret with the wrong details is a stolen secret: same treatment.
    const matches =
      grant.clientId === clientId &&
      grant.resource === mcpResource(site) &&
      (kind === 'refresh' ||
        (form.get('redirect_uri') === token.redirectUri &&
          timingSafeEqualString(createHash('sha256').update(verifier).digest('base64url'), token.codeChallenge ?? '')));
    if (!matches) {
      await revokeGrant(tx, grant.id);
      return refuse('invalid_grant');
    }
    const asked = form.get('scope')?.split(' ').filter((scope) => scope && scope !== 'offline_access') ?? [];
    // A viewer's app was given less than it asked for, and may ask for its first list again.
    // It still gets only what was granted, and the answer says so.
    const viewer = VIEWER_SCOPES.some((scope) => grant.scopes.includes(scope));
    if (!viewer && !asked.every((scope) => grant.scopes.includes(scope))) return refuse('invalid_scope');

    const access = newToken();
    const refresh = newToken();
    const after = (seconds: number) => new Date(now.getTime() + seconds * 1000);
    await tx.update(oauthTokens).set({ usedAt: now }).where(eq(oauthTokens.tokenHash, tokenHash));
    await tx.insert(oauthTokens).values([
      { kind: 'access', tokenHash: hashToken(access), grantId: grant.id, expiresAt: after(ACCESS_SECONDS) },
      { kind: 'refresh', tokenHash: hashToken(refresh), grantId: grant.id, expiresAt: after(REFRESH_SECONDS) },
    ]);
    return {
      ok: true,
      body: {
        access_token: access,
        token_type: 'Bearer',
        expires_in: ACCESS_SECONDS,
        refresh_token: refresh,
        scope: grant.scopes.join(' '),
      },
    };
  });
}

/** RFC 7009. Either token ends the whole connection. Says nothing about whether the token existed. */
export async function revokeToken(form: URLSearchParams): Promise<void> {
  const token = form.get('token');
  if (!isTokenShaped(token)) return;
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ grantId: oauthGrants.id, clientId: oauthGrants.clientId })
      .from(oauthTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
      .where(eq(oauthTokens.tokenHash, hashToken(token)));
    if (row && (form.get('client_id') ?? row.clientId) === row.clientId) await revokeGrant(tx, row.grantId);
  });
}
