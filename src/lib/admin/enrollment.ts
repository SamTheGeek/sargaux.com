/**
 * One-time links that add a passkey. A link does that and nothing else: it
 * doesn't sign anyone in, and it dies when used, when its time is up (15 minutes,
 * or a day for a viewer's), or when a newer link is made for the same person.
 */
import { randomBytes } from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { getDb, type Database } from '../../db/client';
import { adminEnrollments, admins, guests, passkeys } from '../../db/schema';
import { logAccess } from './audit';
import { saveChallenge, spendChallenge } from './passkeys';
import type { Site } from './site';
import { hashToken, isTokenShaped, newToken } from './tokens';

export const ENROLLMENT_MINUTES = 15;
/** For a link we make for a parent, who may not open the message at once. */
export const VIEWER_ENROLLMENT_MINUTES = 24 * 60;
/** ES256, RS256, EdDSA. Named so a runtime upgrade can't start offering one an older runtime can't check. */
const ALGORITHMS = [-7, -257, -8];

/** The two of us. Public names, already on the site. */
export const ADMIN_PEOPLE = [
  { name: 'Sam', guest: { firstName: 'Samuel', lastName: 'Gross' } },
  { name: 'Margaux', guest: { firstName: 'Margaux', lastName: 'Ancel' } },
] as const;

/** Creates whichever admin rows are missing and links each to its guest row when there is exactly one. */
export async function ensureAdmins(db: Database): Promise<{ id: string; name: string; guestId: string | null }[]> {
  const result = [];
  for (const person of ADMIN_PEOPLE) {
    // A viewer who happens to share the name is someone else.
    const matches = await db
      .select({ id: guests.id })
      .from(guests)
      .where(
        and(
          eq(guests.firstName, person.guest.firstName),
          eq(guests.lastName, person.guest.lastName),
          eq(guests.isTest, false),
          isNull(guests.removedAt)
        )
      );
    const guestId = matches.length === 1 ? matches[0].id : null;
    let [admin] = await db.select().from(admins).where(and(eq(admins.name, person.name), eq(admins.role, 'owner')));
    if (!admin) {
      [admin] = await db
        .insert(admins)
        .values({ name: person.name, role: 'owner', guestId, webauthnUserId: new Uint8Array(randomBytes(32)) })
        .returning();
    } else if (!admin.guestId && guestId) {
      [admin] = await db.update(admins).set({ guestId }).where(eq(admins.id, admin.id)).returning();
    }
    if (!admin.disabledAt) result.push({ id: admin.id, name: admin.name, guestId: admin.guestId });
  }
  return result;
}

export interface EnrollmentLink {
  link: string;
  minutes: number;
}

/** Null for an unknown or disabled person. The link itself is never stored. */
export async function createEnrollmentLink(
  db: Database,
  site: Site,
  adminId: string,
  createdByAdminId: string | null
): Promise<EnrollmentLink | null> {
  const token = newToken();
  const now = new Date();
  return db.transaction(async (tx) => {
    const [admin] = await tx
      .select({ id: admins.id, role: admins.role })
      .from(admins)
      .where(and(eq(admins.id, adminId), isNull(admins.disabledAt)))
      .for('update');
    if (!admin) return null;
    const minutes = admin.role === 'viewer' && createdByAdminId !== adminId ? VIEWER_ENROLLMENT_MINUTES : ENROLLMENT_MINUTES;
    await tx
      .update(adminEnrollments)
      .set({ expiresAt: now })
      .where(
        and(eq(adminEnrollments.adminId, adminId), isNull(adminEnrollments.usedAt), gt(adminEnrollments.expiresAt, now))
      );
    const [link] = await tx
      .insert(adminEnrollments)
      .values({
        tokenHash: hashToken(token),
        adminId,
        createdByAdminId,
        expiresAt: new Date(now.getTime() + minutes * 60_000),
      })
      .returning({ id: adminEnrollments.id });
    await logAccess(tx, {
      action: 'access.link-created',
      adminId: createdByAdminId,
      table: 'admin_enrollments',
      rowKey: link.id,
      detail: { for: adminId },
    });
    // After the #, so the token is never sent in a request line or written to a log.
    return { link: `${site.origin}/admin/enroll#${token}`, minutes };
  });
}

async function liveEnrollment(token: unknown) {
  if (!isTokenShaped(token)) return null;
  const [row] = await getDb()
    .select({ id: adminEnrollments.id, admin: admins })
    .from(adminEnrollments)
    .innerJoin(admins, eq(admins.id, adminEnrollments.adminId))
    .where(
      and(
        eq(adminEnrollments.tokenHash, hashToken(token)),
        isNull(adminEnrollments.usedAt),
        gt(adminEnrollments.expiresAt, new Date()),
        isNull(admins.disabledAt)
      )
    );
  return row ?? null;
}

export async function enrollmentOptions(site: Site, token: unknown) {
  const enrollment = await liveEnrollment(token);
  if (!enrollment) return null;
  const { admin } = enrollment;
  const existing = await getDb()
    .select({ id: passkeys.id, transports: passkeys.transports })
    .from(passkeys)
    .where(and(eq(passkeys.adminId, admin.id), eq(passkeys.rpId, site.rpId), isNull(passkeys.revokedAt)));
  const options = await generateRegistrationOptions({
    rpName: 'Chez Sargaux',
    rpID: site.rpId,
    userName: admin.name,
    userDisplayName: admin.name,
    userID: new Uint8Array(admin.webauthnUserId),
    attestationType: 'none',
    excludeCredentials: existing,
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: ALGORITHMS,
  });
  await saveChallenge('enroll', options.challenge, { adminId: admin.id, subject: enrollment.id });
  return options;
}

/** Adds the passkey and uses up the link together, or does neither. */
export async function completeEnrollment(
  site: Site,
  token: unknown,
  answer: unknown,
  label: string
): Promise<boolean> {
  const enrollment = await liveEnrollment(token);
  if (!enrollment) return false;
  const adminId = enrollment.admin.id;
  const challenge = await spendChallenge('enroll', answer, { adminId, subject: enrollment.id });
  if (!challenge) return false;

  let info;
  try {
    const result = await verifyRegistrationResponse({
      response: answer as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!result.verified) return false;
    info = result.registrationInfo;
  } catch (error) {
    console.warn('Passkey enrollment refused:', error instanceof Error ? error.message : error);
    return false;
  }

  const { credential } = info;
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [used] = await tx
      .update(adminEnrollments)
      .set({ usedAt: now })
      .where(
        and(
          eq(adminEnrollments.id, enrollment.id),
          isNull(adminEnrollments.usedAt),
          gt(adminEnrollments.expiresAt, now)
        )
      )
      .returning({ id: adminEnrollments.id });
    if (!used) return false;
    await tx.insert(passkeys).values({
      id: credential.id,
      adminId,
      rpId: site.rpId,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
      label: label.toWellFormed().replaceAll('\0', '').trim().slice(0, 60) || 'Passkey',
    });
    await logAccess(tx, {
      action: 'access.passkey-added',
      adminId,
      table: 'passkeys',
      rowKey: credential.id,
      detail: { hostname: site.rpId },
    });
    return true;
  });
}
