/**
 * Admin sessions. The only thing that opens `/admin` is this cookie, and the
 * only thing that creates it is a passkey. The guest cookie, the gallery pass
 * and the endpoints' bearer secret are never looked at here.
 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { adminSessions, admins, passkeys } from '../../db/schema';
import type { AdminSession } from '../store/contract';
import { fail, requireOwnPage, type AccessContext } from './http';
import { siteFor, type Site } from './site';
import { hashToken, isTokenShaped, newToken } from './tokens';

const SESSION_DAYS = 30;
/** How long one use of the passkey covers sensitive actions. */
export const RECENT_PASSKEY_MS = 5 * 60 * 1000;
const SEEN_EVERY_MS = 5 * 60 * 1000;

/** `__Host-` makes browsers refuse the cookie unless it is secure and from this exact host. */
export const adminCookieName = (site: Site): string => (site.secure ? '__Host-sargaux_admin' : 'sargaux_admin');

// Lax, not Strict: claude.ai and chatgpt.com link to the consent page, and a
// Strict cookie would not be sent there.
const cookieOptions = (site: Site) =>
  ({ path: '/', httpOnly: true, secure: site.secure, sameSite: 'lax' }) as const;

/** Call only straight after a passkey check. Replaces whatever session the browser had. */
export async function startSession(
  context: AccessContext,
  site: Site,
  verified: { adminId: string; passkeyId: string }
): Promise<void> {
  await endSession(context, site);
  const token = newToken();
  await getDb()
    .insert(adminSessions)
    .values({
      ...verified,
      tokenHash: hashToken(token),
      userAgent: context.request.headers.get('user-agent')?.slice(0, 300),
      expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000),
    });
  context.cookies.set(adminCookieName(site), token, { ...cookieOptions(site), maxAge: SESSION_DAYS * 86_400 });
}

export async function endSession(context: AccessContext, site: Site): Promise<void> {
  const token = context.cookies.get(adminCookieName(site))?.value;
  if (!token) return;
  await getDb()
    .update(adminSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(adminSessions.tokenHash, hashToken(token)), isNull(adminSessions.revokedAt)));
  context.cookies.delete(adminCookieName(site), cookieOptions(site));
}

/** Who is signed in, or null. Without the cookie it never touches the database. */
export async function getAdminSession(context: AccessContext): Promise<AdminSession | null> {
  const site = siteFor(context.url);
  const token = site && context.cookies.get(adminCookieName(site))?.value;
  if (!site || !isTokenShaped(token)) return null;

  const db = getDb();
  const now = new Date();
  const [row] = await db
    .select({
      sessionId: adminSessions.id,
      adminId: admins.id,
      name: admins.name,
      guestId: admins.guestId,
      verifiedAt: adminSessions.verifiedAt,
      lastSeenAt: adminSessions.lastSeenAt,
    })
    .from(adminSessions)
    .innerJoin(admins, eq(admins.id, adminSessions.adminId))
    .innerJoin(passkeys, eq(passkeys.id, adminSessions.passkeyId))
    .where(
      and(
        eq(adminSessions.tokenHash, hashToken(token)),
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, now),
        isNull(admins.disabledAt),
        isNull(passkeys.revokedAt),
        eq(passkeys.rpId, site.rpId)
      )
    );
  if (!row) return null;

  const { lastSeenAt, ...session } = row;
  if (now.getTime() - lastSeenAt.getTime() > SEEN_EVERY_MS) {
    await db.update(adminSessions).set({ lastSeenAt: now }).where(eq(adminSessions.id, row.sessionId));
  }
  return session;
}

/**
 * For every admin page:
 *
 *   const admin = await getAdminSession(Astro);
 *   if (!admin) return signInFirst(Astro);
 *
 * Goes to the sign-in, which comes back here afterwards.
 */
export function signInFirst({ url }: Pick<AccessContext, 'url'>): Response {
  const location = `/admin?next=${encodeURIComponent(url.pathname + url.search)}`;
  return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'private, no-store' } });
}

/**
 * For every admin endpoint:
 *
 *   const admin = await requireAdmin(context);
 *   if (admin instanceof Response) return admin;
 *
 * 401 when not signed in. Anything but a GET must also come from our own pages.
 */
export async function requireAdmin(context: AccessContext): Promise<AdminSession | Response> {
  const session = await getAdminSession(context);
  if (!session) return fail(401, 'unauthorized');
  if (!['GET', 'HEAD'].includes(context.request.method)) {
    const site = requireOwnPage(context);
    if (site instanceof Response) return site;
  }
  return session;
}

/** Like `requireAdmin`, plus the passkey itself within the last few minutes. The page asks and retries on this 403. */
export async function requireRecentPasskey(context: AccessContext): Promise<AdminSession | Response> {
  const session = await requireAdmin(context);
  if (session instanceof Response) return session;
  return Date.now() - session.verifiedAt.getTime() <= RECENT_PASSKEY_MS ? session : fail(403, 'passkey_required');
}

/** Records that the passkey was just used again in this session. */
export async function markVerified(session: AdminSession): Promise<void> {
  await getDb().update(adminSessions).set({ verifiedAt: new Date() }).where(eq(adminSessions.id, session.sessionId));
}
