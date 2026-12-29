/**
 * Who is calling `/mcp`.
 *
 *   const caller = await verifyAccessToken(request, ['wedding:write']);
 *   if (caller instanceof Response) return caller;
 *   await records.update(table, id, values, caller.actor);
 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { admins, oauthClients, oauthGrants, oauthTokens } from '../../db/schema';
import { json } from '../admin/http';
import { siteFor } from '../admin/site';
import { hashToken, isTokenShaped } from '../admin/tokens';
import type { Actor } from '../store/contract';
import type { PersonSession } from '../store/contract';
import { bearerChallenge, mcpResource, type Scope } from './config';

export interface McpCaller {
  /** Pass to every write, so History shows who and through which app. */
  actor: Actor & { adminId: string };
  name: string;
  /** Read afresh on every call. Decides which tools and which database login they get. */
  role: PersonSession['role'];
  grantId: string;
  scopes: string[];
}

const USED_EVERY_MS = 60_000;

/**
 * The caller, or the exact response to send: 401 without a good token, 403 when
 * it lacks a scope. Reading, of the kind their role allows, is always needed. The token is read from the `Authorization` header only, and
 * must have been issued for this site's own MCP address.
 */
export async function verifyAccessToken(request: Request, needs: Scope[] = []): Promise<McpCaller | Response> {
  const site = siteFor(new URL(request.url));
  if (!site) return json({ error: 'not_found' }, 404);
  const token = request.headers.get('authorization')?.match(/^Bearer +([^ ]+)$/i)?.[1];
  const denied = () =>
    json({ error: 'invalid_token' }, 401, {
      'WWW-Authenticate': bearerChallenge(site, token ? 'invalid_token' : undefined),
    });
  if (!isTokenShaped(token)) return denied();

  const db = getDb();
  const now = new Date();
  const [row] = await db
    .select({ grant: oauthGrants, app: oauthClients.app, name: admins.name, role: admins.role })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
    .innerJoin(admins, eq(admins.id, oauthGrants.adminId))
    .where(
      and(
        eq(oauthTokens.tokenHash, hashToken(token)),
        eq(oauthTokens.kind, 'access'),
        gt(oauthTokens.expiresAt, now),
        eq(oauthGrants.resource, mcpResource(site)),
        isNull(oauthGrants.revokedAt),
        isNull(oauthClients.revokedAt),
        isNull(admins.disabledAt)
      )
    );
  if (!row) return denied();

  const { grant } = row;
  // The connection must be the kind this person may have now. If their role has changed
  // since, they connect again. A viewer is never offered more: asking wouldn't get it.
  if (row.role === 'viewer' ? !grant.scopes.includes('guests:read') : grant.scopes.includes('guests:read')) return denied();
  if (row.role === 'viewer' && needs.some((scope) => scope !== 'guests:read')) return json({ error: 'insufficient_scope' }, 403);
  if (row.role === 'owner' && !['wedding:read' as const, ...needs].every((scope) => grant.scopes.includes(scope))) {
    // Name what they already have too: apps don't reliably remember it.
    const scopes = [...new Set(['wedding:read', ...grant.scopes, ...needs])] as Scope[];
    return json({ error: 'insufficient_scope' }, 403, {
      'WWW-Authenticate': bearerChallenge(site, 'insufficient_scope', scopes),
    });
  }
  if (!grant.lastUsedAt || now.getTime() - grant.lastUsedAt.getTime() > USED_EVERY_MS) {
    await db.update(oauthGrants).set({ lastUsedAt: now }).where(eq(oauthGrants.id, grant.id));
  }
  return {
    actor: { channel: row.app, adminId: grant.adminId },
    name: row.name,
    role: row.role,
    grantId: grant.id,
    scopes: grant.scopes,
  };
}
