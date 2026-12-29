/**
 * The passkey ceremonies: signing in, and confirming one exact action.
 * (Adding a passkey is in `enrollment.ts`.)
 *
 * Each starts by storing a random challenge and ends by spending it. Spending
 * comes first and happens once, so a captured answer can't be replayed even if
 * the rest of the check fails. Face ID, Touch ID or a PIN is always required.
 */
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import { and, eq, gt, isNull, lt, type SQL } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { admins, passkeys, webauthnChallenges } from '../../db/schema';
import type { PersonSession } from '../store/contract';
import type { Site } from './site';

type Purpose = (typeof webauthnChallenges.$inferSelect)['purpose'];
type PublicKeyOptions = Awaited<ReturnType<typeof generateAuthenticationOptions>>;

const CHALLENGE_MS = 5 * 60 * 1000;
/** The subject for "it's still me", which refreshes `verifiedAt` and approves nothing else. */
export const REVERIFY_SUBJECT = 'reverify';

export async function saveChallenge(
  purpose: Purpose,
  challenge: string,
  bound: { adminId?: string; subject?: string } = {}
): Promise<void> {
  const db = getDb();
  // Anyone can ask to sign in, so old challenges can't be left to pile up.
  await db.delete(webauthnChallenges).where(lt(webauthnChallenges.expiresAt, new Date(Date.now() - 86_400_000)));
  await db
    .insert(webauthnChallenges)
    .values({ purpose, challenge, ...bound, expiresAt: new Date(Date.now() + CHALLENGE_MS) });
}

/** The challenge a browser's answer was made for, if it is ours, unspent and for exactly this. */
export async function spendChallenge(
  purpose: Purpose,
  answer: unknown,
  bound: { adminId?: string; subject?: string } = {}
): Promise<string | null> {
  const challenge = challengeIn(answer);
  if (!challenge) return null;
  const matches = (column: typeof webauthnChallenges.adminId | typeof webauthnChallenges.subject, value?: string): SQL =>
    value === undefined ? isNull(column) : eq(column, value);
  const now = new Date();
  const [spent] = await getDb()
    .update(webauthnChallenges)
    .set({ usedAt: now })
    .where(
      and(
        eq(webauthnChallenges.challenge, challenge),
        eq(webauthnChallenges.purpose, purpose),
        matches(webauthnChallenges.adminId, bound.adminId),
        matches(webauthnChallenges.subject, bound.subject),
        isNull(webauthnChallenges.usedAt),
        gt(webauthnChallenges.expiresAt, now)
      )
    )
    .returning({ challenge: webauthnChallenges.challenge });
  return spent?.challenge ?? null;
}

function challengeIn(answer: unknown): string | null {
  try {
    const encoded = (answer as AuthenticationResponseJSON).response.clientDataJSON;
    const { challenge } = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return typeof challenge === 'string' && /^[\w-]+$/.test(challenge) ? challenge : null;
  } catch {
    return null;
  }
}

/** Usernameless: no passkey list is sent, so the page never says who the admins are. */
export async function signInOptions(site: Site): Promise<PublicKeyOptions> {
  const options = await generateAuthenticationOptions({ rpID: site.rpId, userVerification: 'required' });
  await saveChallenge('sign-in', options.challenge);
  return options;
}

export async function verifySignIn(site: Site, answer: unknown) {
  const challenge = await spendChallenge('sign-in', answer);
  return challenge ? verifyPasskey(site, answer as AuthenticationResponseJSON, challenge) : null;
}

/**
 * Starts approval of one exact thing. `subject` must spell out everything being
 * approved, such as `email:{draftId}:{contentHash}`.
 */
export async function confirmOptions(site: Site, session: PersonSession, subject: string): Promise<PublicKeyOptions> {
  const own = await getDb()
    .select({ id: passkeys.id, transports: passkeys.transports })
    .from(passkeys)
    .where(and(eq(passkeys.adminId, session.adminId), eq(passkeys.rpId, site.rpId), isNull(passkeys.revokedAt)));
  const options = await generateAuthenticationOptions({
    rpID: site.rpId,
    userVerification: 'required',
    allowCredentials: own,
  });
  await saveChallenge('confirm', options.challenge, { adminId: session.adminId, subject });
  return options;
}

/**
 * True once, only for the same person and the same subject. The caller must
 * build `subject` from what it is about to do, never take it from the request.
 */
export async function verifyConfirm(
  site: Site,
  session: PersonSession,
  subject: string,
  answer: unknown
): Promise<boolean> {
  const challenge = await spendChallenge('confirm', answer, { adminId: session.adminId, subject });
  if (!challenge) return false;
  const verified = await verifyPasskey(site, answer as AuthenticationResponseJSON, challenge, session.adminId);
  return verified !== null;
}

async function verifyPasskey(
  site: Site,
  answer: AuthenticationResponseJSON,
  challenge: string,
  onlyAdminId?: string
): Promise<{ adminId: string; passkeyId: string; guestId: string | null } | null> {
  if (typeof answer.id !== 'string') return null;
  const db = getDb();
  const [found] = await db
    .select({ passkey: passkeys, admin: admins })
    .from(passkeys)
    .innerJoin(admins, eq(admins.id, passkeys.adminId))
    .where(
      and(
        eq(passkeys.id, answer.id),
        eq(passkeys.rpId, site.rpId),
        isNull(passkeys.revokedAt),
        isNull(admins.disabledAt)
      )
    );
  if (!found || (onlyAdminId && found.admin.id !== onlyAdminId)) return null;

  // Usernameless answers must name the account; when any answer does, it has to be the right one.
  const handle = answer.response.userHandle;
  const expected = Buffer.from(found.admin.webauthnUserId).toString('base64url');
  if (handle ? handle !== expected : !onlyAdminId) return null;

  try {
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response: answer,
      expectedChallenge: challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.rpId,
      requireUserVerification: true,
      credential: {
        id: found.passkey.id,
        publicKey: new Uint8Array(found.passkey.publicKey),
        counter: found.passkey.counter,
      },
    });
    if (!verified) return null;
    await db
      .update(passkeys)
      .set({
        counter: authenticationInfo.newCounter,
        backedUp: authenticationInfo.credentialBackedUp,
        lastUsedAt: new Date(),
      })
      .where(eq(passkeys.id, found.passkey.id));
  } catch (error) {
    console.warn('Passkey refused:', error instanceof Error ? error.message : error);
    return null;
  }
  return { adminId: found.admin.id, passkeyId: found.passkey.id, guestId: found.admin.guestId };
}
