/** What the security screen shows and can revoke. Both admins see and can revoke everything. */
import { and, desc, eq, exists, gt, isNull, or } from 'drizzle-orm';
import { getDb, type Tx } from '../../db/client';
import { adminEnrollments, adminSessions, admins, oauthClients, oauthGrants, oauthTokens, passkeys } from '../../db/schema';
import { logAccess } from './audit';

export async function listAccess() {
  const db = getDb();
  const now = new Date();
  const liveToken = db
    .select({ hash: oauthTokens.tokenHash })
    .from(oauthTokens)
    .where(and(eq(oauthTokens.grantId, oauthGrants.id), isNull(oauthTokens.usedAt), gt(oauthTokens.expiresAt, now)));

  const people = await db
    .select({ id: admins.id, name: admins.name })
    .from(admins)
    .where(isNull(admins.disabledAt))
    .orderBy(admins.createdAt);
  const keys = await db
    .select({
      id: passkeys.id,
      owner: admins.name,
      label: passkeys.label,
      hostname: passkeys.rpId,
      backedUp: passkeys.backedUp,
      createdAt: passkeys.createdAt,
      lastUsedAt: passkeys.lastUsedAt,
    })
    .from(passkeys)
    .innerJoin(admins, eq(admins.id, passkeys.adminId))
    .where(isNull(passkeys.revokedAt))
    .orderBy(admins.name, passkeys.createdAt);
  const sessions = await db
    .select({
      id: adminSessions.id,
      owner: admins.name,
      userAgent: adminSessions.userAgent,
      createdAt: adminSessions.createdAt,
      lastSeenAt: adminSessions.lastSeenAt,
    })
    .from(adminSessions)
    .innerJoin(admins, eq(admins.id, adminSessions.adminId))
    .where(and(isNull(adminSessions.revokedAt), gt(adminSessions.expiresAt, now)))
    .orderBy(desc(adminSessions.lastSeenAt));
  const apps = await db
    .select({
      id: oauthGrants.id,
      owner: admins.name,
      name: oauthClients.name,
      scopes: oauthGrants.scopes,
      createdAt: oauthGrants.createdAt,
      lastUsedAt: oauthGrants.lastUsedAt,
    })
    .from(oauthGrants)
    .innerJoin(admins, eq(admins.id, oauthGrants.adminId))
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
    .where(and(isNull(oauthGrants.revokedAt), exists(liveToken)))
    .orderBy(desc(oauthGrants.createdAt));
  return { people, passkeys: keys, sessions, apps };
}

/**
 * Also ends everything the passkey may have opened: its sessions, and its owner's
 * unused sign-in links and connected apps. A lost phone could have made either,
 * and connecting an app again takes a minute.
 */
export async function revokePasskey(id: string, byAdminId: string): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .update(passkeys)
      .set({ revokedAt: now })
      .where(and(eq(passkeys.id, id), isNull(passkeys.revokedAt)))
      .returning({ id: passkeys.id, adminId: passkeys.adminId });
    if (!row) return false;
    await tx
      .update(adminSessions)
      .set({ revokedAt: now })
      .where(and(eq(adminSessions.passkeyId, id), isNull(adminSessions.revokedAt)));
    await expireLinks(tx, row.adminId);
    await tx
      .update(oauthGrants)
      .set({ revokedAt: now })
      .where(and(eq(oauthGrants.adminId, row.adminId), isNull(oauthGrants.revokedAt)));
    await logAccess(tx, { action: 'access.passkey-revoked', adminId: byAdminId, table: 'passkeys', rowKey: id });
    return true;
  });
}

/** Unused sign-in links made by or for this person. Whoever held the session may have kept one. */
async function expireLinks(tx: Tx, adminId: string): Promise<void> {
  const now = new Date();
  await tx
    .update(adminEnrollments)
    .set({ expiresAt: now })
    .where(
      and(
        or(eq(adminEnrollments.adminId, adminId), eq(adminEnrollments.createdByAdminId, adminId)),
        isNull(adminEnrollments.usedAt),
        gt(adminEnrollments.expiresAt, now)
      )
    );
}

/** Also ends its owner's unused sign-in links. Connected apps are listed beside it, to end one by one. */
export async function revokeSession(id: string, byAdminId: string): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt)))
      .returning({ adminId: adminSessions.adminId });
    if (!row) return false;
    await expireLinks(tx, row.adminId);
    await logAccess(tx, { action: 'access.session-revoked', adminId: byAdminId, table: 'admin_sessions', rowKey: id });
    return true;
  });
}

/** Every token under the grant stops working at once. */
export async function revokeApp(id: string, byAdminId: string): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(oauthGrants)
      .set({ revokedAt: new Date() })
      .where(and(eq(oauthGrants.id, id), isNull(oauthGrants.revokedAt)))
      .returning({ id: oauthGrants.id });
    if (!row) return false;
    await logAccess(tx, { action: 'access.app-disconnected', adminId: byAdminId, table: 'oauth_grants', rowKey: id });
    return true;
  });
}
