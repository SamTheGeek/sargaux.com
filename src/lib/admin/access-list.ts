/**
 * What the security screen shows and can revoke. An admin sees and can revoke
 * everything. A viewer has only their own, and someone else's is simply not found.
 */
import { and, desc, eq, exists, gt, isNull, or, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { getDb, type Tx } from '../../db/client';
import { adminEnrollments, adminSessions, admins, oauthClients, oauthGrants, oauthTokens, passkeys } from '../../db/schema';
import type { PersonSession } from '../store/contract';
import { logAccess } from './audit';

type By = Pick<PersonSession, 'adminId' | 'role'>;
const within = (by: By, owner: PgColumn): SQL | undefined => (by.role === 'owner' ? undefined : eq(owner, by.adminId));

export async function listAccess(by: By) {
  const db = getDb();
  const now = new Date();
  const liveToken = db
    .select({ hash: oauthTokens.tokenHash })
    .from(oauthTokens)
    .where(and(eq(oauthTokens.grantId, oauthGrants.id), isNull(oauthTokens.usedAt), gt(oauthTokens.expiresAt, now)));

  const people = await db
    .select({ id: admins.id, name: admins.name, role: admins.role })
    .from(admins)
    .where(and(isNull(admins.disabledAt), within(by, admins.id)))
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
    .where(and(isNull(passkeys.revokedAt), within(by, passkeys.adminId)))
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
    .where(and(isNull(adminSessions.revokedAt), gt(adminSessions.expiresAt, now), within(by, adminSessions.adminId)))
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
    .where(and(isNull(oauthGrants.revokedAt), exists(liveToken), within(by, oauthGrants.adminId)))
    .orderBy(desc(oauthGrants.createdAt));
  return { people, passkeys: keys, sessions, apps };
}

/**
 * Also ends everything the passkey may have opened: its sessions, and its owner's
 * unused sign-in links and connected apps. A lost phone could have made either,
 * and connecting an app again takes a minute.
 */
export async function revokePasskey(id: string, by: By): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .update(passkeys)
      .set({ revokedAt: now })
      .where(and(eq(passkeys.id, id), isNull(passkeys.revokedAt), within(by, passkeys.adminId)))
      .returning({ id: passkeys.id, adminId: passkeys.adminId });
    if (!row) return false;
    await tx
      .update(adminSessions)
      .set({ revokedAt: now })
      .where(and(eq(adminSessions.passkeyId, id), isNull(adminSessions.revokedAt)));
    await expireLinks(tx, row.adminId);
    await disconnectApps(tx, row.adminId);
    await logAccess(tx, { action: 'access.passkey-revoked', adminId: by.adminId, table: 'passkeys', rowKey: id });
    return true;
  });
}

const disconnectApps = (tx: Tx, adminId: string) =>
  tx
    .update(oauthGrants)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthGrants.adminId, adminId), isNull(oauthGrants.revokedAt)));

/** Ends everything a person has: passkeys, sessions, unused links and connected apps. */
export async function endAllAccess(tx: Tx, adminId: string): Promise<void> {
  const revokedAt = new Date();
  await tx.update(passkeys).set({ revokedAt }).where(and(eq(passkeys.adminId, adminId), isNull(passkeys.revokedAt)));
  await tx.update(adminSessions).set({ revokedAt }).where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)));
  await expireLinks(tx, adminId);
  await disconnectApps(tx, adminId);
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
export async function revokeSession(id: string, by: By): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt), within(by, adminSessions.adminId)))
      .returning({ adminId: adminSessions.adminId });
    if (!row) return false;
    await expireLinks(tx, row.adminId);
    await logAccess(tx, { action: 'access.session-revoked', adminId: by.adminId, table: 'admin_sessions', rowKey: id });
    return true;
  });
}

/** Every token under the grant stops working at once. */
export async function revokeApp(id: string, by: By): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(oauthGrants)
      .set({ revokedAt: new Date() })
      .where(and(eq(oauthGrants.id, id), isNull(oauthGrants.revokedAt), within(by, oauthGrants.adminId)))
      .returning({ id: oauthGrants.id });
    if (!row) return false;
    await logAccess(tx, { action: 'access.app-disconnected', adminId: by.adminId, table: 'oauth_grants', rowKey: id });
    return true;
  });
}
