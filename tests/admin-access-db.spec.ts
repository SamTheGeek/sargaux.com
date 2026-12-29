import { eq } from 'drizzle-orm';
import {
  adminEnrollments,
  adminSessions,
  admins,
  auditLog,
  guests,
  households,
  oauthClients,
  oauthGrants,
  passkeys,
  webauthnChallenges,
} from '../src/db/schema';
import { AUTH_COOKIE_NAME, createSessionToken, parseSessionToken } from '../src/lib/auth';
import { listAccess } from '../src/lib/admin/access-list';
import { issueGuestCookie } from '../src/lib/admin/guest-cookie';
import { confirmOptions, verifyConfirm } from '../src/lib/admin/passkeys';
import { adminCookieName, getAdminSession, requireAdmin, requireRecentPasskey } from '../src/lib/admin/session';
import { LIVE_SITE, LOCAL_SITE } from '../src/lib/admin/site';
import { GALLERY_PASS_COOKIE } from '../src/lib/gallery-pass';
import { resetRateLimitsForTests } from '../src/lib/rate-limit';
import { POST as link } from '../src/pages/api/admin/auth/link';
import { POST as options } from '../src/pages/api/admin/auth/options';
import { POST as revoke } from '../src/pages/api/admin/auth/revoke';
import { POST as signIn } from '../src/pages/api/admin/auth/sign-in';
import { POST as signOut } from '../src/pages/api/admin/auth/sign-out';
import { POST as verify } from '../src/pages/api/admin/auth/verify';
import { linkToken, people, signedIn, tryEnroll, trySignIn } from './helpers-admin';
import { expect, test } from './helpers-db';
import { FakeBrowser, SoftwarePasskey } from './helpers-webauthn';

process.env.SESSION_HMAC_SECRET ??= 'test-session-hmac-secret-for-playwright';

const session = (browser: FakeBrowser) => getAdminSession(browser.context('/admin'));
const past = () => new Date(Date.now() - 1000);

test.beforeEach(() => resetRateLimitsForTests());

test.describe('enrollment links', () => {
  test('add one passkey, sign nobody in, and work once', async ({ db }) => {
    const { sam } = await people(db);
    const token = await linkToken(db, sam.id);
    const first = await tryEnroll(token);
    expect(first.status).toBe(200);
    expect(first.browser.jar.size).toBe(0);

    expect(await tryEnroll(token)).toMatchObject({ status: 410 });
    expect(await db.select().from(passkeys)).toMatchObject([{ adminId: sam.id, rpId: 'localhost', label: 'Test' }]);
  });

  test('two tabs racing one link add one passkey', async ({ db }) => {
    const { sam } = await people(db);
    const token = await linkToken(db, sam.id);
    const results = await Promise.all([tryEnroll(token), tryEnroll(token)]);
    expect(results.filter((result) => result.status === 200)).toHaveLength(1);
    expect(await db.select().from(passkeys)).toHaveLength(1);
  });

  test('stop working when expired, replaced by a newer one, or made up', async ({ db }) => {
    const { sam } = await people(db);
    const replaced = await linkToken(db, sam.id);
    const expired = await linkToken(db, sam.id);
    expect((await tryEnroll(replaced)).status).toBe(410);
    await db.update(adminEnrollments).set({ expiresAt: past() });
    expect((await tryEnroll(expired)).status).toBe(410);
    expect((await tryEnroll('A'.repeat(43))).status).toBe(410);
  });

  test('refuse a passkey made on another site or without Face ID, and stay usable', async ({ db }) => {
    const { sam } = await people(db);
    const token = await linkToken(db, sam.id);
    expect((await tryEnroll(token, undefined, { origin: 'https://sargaux.example' })).status).toBe(400);
    expect((await tryEnroll(token, undefined, { noUserVerification: true })).status).toBe(400);
    expect((await tryEnroll(token)).status).toBe(200);
  });

  test('running the script twice creates each admin once, linked to their guest row', async ({ db }) => {
    const [household] = await db.insert(households).values({}).returning();
    expect((await people(db)).sam.guestId).toBeNull();
    const [guest] = await db
      .insert(guests)
      .values({ householdId: household.id, firstName: 'Samuel', lastName: 'Gross' })
      .returning();
    expect((await people(db)).sam.guestId).toBe(guest.id);
    expect(await db.select().from(admins)).toHaveLength(2);
  });
});

test.describe('signing in', () => {
  test('stores only a hash and says who it is', async ({ db }) => {
    const { sam } = await people(db);
    const { browser } = await signedIn(db, sam.id);
    expect(await session(browser)).toMatchObject({ adminId: sam.id, name: 'Sam' });
    const [row] = await db.select().from(adminSessions);
    expect(row.tokenHash).not.toBe(browser.jar.get(adminCookieName(LOCAL_SITE)));
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeCloseTo(30 * 86_400_000, -5);
  });

  test('refuses the same answer twice', async ({ db }) => {
    const { sam } = await people(db);
    const { passkey } = await signedIn(db, sam.id);
    const browser = new FakeBrowser();
    const start = await browser.post(options, { purpose: 'sign-in' });
    const response = passkey.get(start.body);
    // A counter that never moves, as on Apple devices, so only the challenge can stop the replay.
    await db.update(passkeys).set({ counter: 0 });
    expect((await browser.post(signIn, { response })).status).toBe(200);
    await db.update(passkeys).set({ counter: 0 });
    const thief = new FakeBrowser();
    expect((await thief.post(signIn, { response })).status).toBe(401);
    expect(thief.jar.size).toBe(0);
  });

  for (const [what, faults] of [
    ['from another origin', { origin: 'https://sargaux.example' }],
    ['for another hostname', { rpId: 'sargaux.com' }],
    ['without Face ID, Touch ID or a PIN', { noUserVerification: true }],
  ] as const) {
    test(`refuses a passkey answer ${what}`, async ({ db }) => {
      const { sam } = await people(db);
      const { passkey } = await signedIn(db, sam.id);
      expect((await trySignIn(new FakeBrowser(), passkey, faults)).status).toBe(401);
    });
  }

  test('refuses an expired challenge, one made for something else, and an unknown passkey', async ({ db }) => {
    const { sam } = await people(db);
    const { browser, passkey } = await signedIn(db, sam.id);
    const stale = await browser.post(options, { purpose: 'sign-in' });
    await db.update(webauthnChallenges).set({ expiresAt: past() });
    expect((await browser.post(signIn, { response: passkey.get(stale.body) })).status).toBe(401);
    const confirm = await browser.post(options, { purpose: 'confirm' });
    expect((await browser.post(signIn, { response: passkey.get(confirm.body) })).status).toBe(401);
    expect((await trySignIn(new FakeBrowser(), new SoftwarePasskey())).status).toBe(401);
  });

  test('refuses calls that do not come from our own pages', async ({ db }) => {
    await people(db);
    for (const origin of ['https://sargaux.example', null]) {
      expect((await new FakeBrowser().post(options, { purpose: 'sign-in' }, origin)).status).toBe(403);
    }
  });

  test('is rate limited', async ({ db }) => {
    await people(db);
    const browser = new FakeBrowser();
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push((await browser.post(signIn, {})).status);
    expect(statuses.slice(19)).toEqual([401, 429]);
  });

  test('also issues the normal guest cookie, and an outage there does not block the admin', async () => {
    const browser = new FakeBrowser();
    const { jar } = browser;
    const { cookies } = browser.context('/');
    await issueGuestCookie(cookies, LOCAL_SITE, 'guest-id', async () => {
      throw new Error('down');
    });
    expect(jar.size).toBe(0);
    await issueGuestCookie(cookies, LOCAL_SITE, 'guest-id', async (id) => ({
      id,
      name: 'Alex Rivera',
      normalizedName: 'alex rivera',
      eventInvitations: ['nyc'],
      isPlusOne: false,
      relatedGuestIds: [],
    }));
    expect(parseSessionToken(jar.get(AUTH_COOKIE_NAME)!)).toMatchObject({ guest: 'Alex Rivera', notionId: 'guest-id' });
  });
});

test.describe('what opens the admin area', () => {
  test('a guest cookie or gallery pass never does, whatever name it carries', async ({ db }) => {
    const { sam } = await people(db);
    const browser = new FakeBrowser();
    browser.jar.set(AUTH_COOKIE_NAME, createSessionToken('Samuel Gross', sam.id, ['nyc', 'france']));
    browser.jar.set(GALLERY_PASS_COOKIE, 'test-gallery-pass-code');
    expect(await session(browser)).toBeNull();
    // Nor does either one, pasted in as the admin cookie.
    for (const value of [...browser.jar.values()]) {
      browser.jar.set(adminCookieName(LOCAL_SITE), value);
      expect(await session(browser)).toBeNull();
    }
    expect((await browser.post(revoke, { kind: 'session', id: sam.id })).status).toBe(401);
  });

  test('a session works only on the hostname it was made on', async ({ db }) => {
    const { sam } = await people(db);
    const { browser } = await signedIn(db, sam.id);
    browser.jar.set(adminCookieName(LIVE_SITE), browser.jar.get(adminCookieName(LOCAL_SITE))!);
    expect(await getAdminSession(browser.context('/admin', {}, 'https://sargaux.com'))).toBeNull();
    expect(await getAdminSession(browser.context('/admin', {}, 'https://sargaux.example'))).toBeNull();
  });

  test('a session ends when expired, signed out, or the admin is disabled', async ({ db }) => {
    const { sam } = await people(db);
    const { browser, passkey } = await signedIn(db, sam.id);
    await db.update(adminSessions).set({ expiresAt: past() });
    expect(await session(browser)).toBeNull();

    await trySignIn(browser, passkey);
    const stolen = new FakeBrowser();
    for (const [name, value] of browser.jar) stolen.jar.set(name, value);
    expect((await browser.post(signOut, {})).status).toBe(200);
    expect(browser.jar.size).toBe(0);
    expect(await session(stolen)).toBeNull();

    await trySignIn(browser, passkey);
    await db.update(admins).set({ disabledAt: new Date() }).where(eq(admins.id, sam.id));
    expect(await session(browser)).toBeNull();
    expect((await trySignIn(new FakeBrowser(), passkey)).status).toBe(401);
  });

  test('changes must come from our own pages even with a session', async ({ db }) => {
    const { sam } = await people(db);
    const { browser } = await signedIn(db, sam.id);
    const foreign = { method: 'POST', headers: { Origin: 'https://sargaux.example' } };
    expect(await requireAdmin(browser.context('/api/admin/x', foreign))).toMatchObject({ status: 403 });
    expect(await requireAdmin(browser.context('/api/admin/x'))).toMatchObject({ adminId: sam.id });
  });
});

test.describe('revoking', () => {
  test('one admin can revoke the other’s passkey, which ends its sessions', async ({ db }) => {
    const { sam, margaux } = await people(db);
    const lost = await signedIn(db, margaux.id);
    const { browser } = await signedIn(db, sam.id);
    expect((await browser.post(revoke, { kind: 'passkey', id: lost.passkey.id })).status).toBe(200);
    expect(await session(lost.browser)).toBeNull();
    expect((await trySignIn(new FakeBrowser(), lost.passkey)).status).toBe(401);
    expect(await session(browser)).not.toBeNull();
    expect((await listAccess({ adminId: sam.id, role: 'owner' })).passkeys).toHaveLength(1);
    expect((await db.select().from(auditLog)).map((row) => row.action)).toContain('access.passkey-revoked');
  });

  test('removing a passkey also ends its owner’s unused sign-in links and connected apps, and nobody else’s', async ({ db }) => {
    const { sam, margaux } = await people(db);
    const lost = await signedIn(db, margaux.id);
    const { browser } = await signedIn(db, sam.id);
    const expiresAt = new Date(Date.now() + 60_000);
    await db.insert(adminEnrollments).values([
      { tokenHash: 'for-herself', adminId: margaux.id, createdByAdminId: margaux.id, expiresAt },
      { tokenHash: 'made-by-her', adminId: sam.id, createdByAdminId: margaux.id, expiresAt },
      { tokenHash: 'his-own', adminId: sam.id, createdByAdminId: sam.id, expiresAt },
    ]);
    await db.insert(oauthClients).values({ id: 'app', name: 'App', registration: 'dcr', app: 'claude' });
    await db.insert(oauthGrants).values([sam, margaux].map(({ id }) => ({ clientId: 'app', adminId: id, resource: 'mcp' })));

    expect((await browser.post(revoke, { kind: 'passkey', id: lost.passkey.id })).status).toBe(200);

    const usable = (await db.select().from(adminEnrollments)).filter((row) => !row.usedAt && row.expiresAt > new Date());
    expect(usable.map((row) => row.tokenHash)).toEqual(['his-own']);
    expect((await browser.post(revoke, { kind: 'passkey', id: 'a\0b' })).status).toBe(400);
    expect((await db.select().from(oauthGrants)).filter((row) => !row.revokedAt).map((row) => row.adminId)).toEqual([sam.id]);
  });

  test('ending a session also ends the unused links its owner made', async ({ db }) => {
    const { sam, margaux } = await people(db);
    await signedIn(db, margaux.id);
    const { browser } = await signedIn(db, sam.id);
    await db.insert(adminEnrollments).values({ tokenHash: 'kept', adminId: sam.id, createdByAdminId: margaux.id, expiresAt: new Date(Date.now() + 60_000) });
    const [{ id }] = await db.select().from(adminSessions).where(eq(adminSessions.adminId, margaux.id));

    expect((await browser.post(revoke, { kind: 'session', id })).status).toBe(200);
    const [link] = await db.select().from(adminEnrollments).where(eq(adminEnrollments.tokenHash, 'kept'));
    expect(link.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  test('a revoked session stops working and the passkey keeps working', async ({ db }) => {
    const { sam } = await people(db);
    const { browser, passkey } = await signedIn(db, sam.id);
    const other = new FakeBrowser();
    await trySignIn(other, passkey);
    const { sessionId } = (await session(other))!;
    expect((await browser.post(revoke, { kind: 'session', id: sessionId })).status).toBe(200);
    expect(await session(other)).toBeNull();
    expect((await trySignIn(other, passkey)).status).toBe(200);
  });
});

test.describe('sensitive actions', () => {
  test('need a recent passkey, which "it’s still me" provides', async ({ db }) => {
    const { sam, margaux } = await people(db);
    const { browser, passkey } = await signedIn(db, sam.id);
    await db.update(adminSessions).set({ verifiedAt: new Date(Date.now() - 6 * 60_000) });
    expect(await requireRecentPasskey(browser.context('/admin'))).toMatchObject({ status: 403 });
    expect(await browser.post(link, { adminId: margaux.id })).toMatchObject({
      status: 403,
      body: { error: 'passkey_required' },
    });

    const start = await browser.post(options, { purpose: 'confirm' });
    expect((await browser.post(verify, { response: passkey.get(start.body) })).status).toBe(200);
    const made = await browser.post(link, { adminId: margaux.id });
    expect(made.body.link).toMatch(/^http:\/\/localhost:1213\/admin\/enroll#[\w-]{43}$/);
  });

  test('a confirmation covers one subject, one person, once', async ({ db }) => {
    const { sam, margaux } = await people(db);
    const { browser, passkey } = await signedIn(db, sam.id);
    const own = (await session(browser))!;
    const ask = async () => passkey.get(await confirmOptions(LOCAL_SITE, own, 'email:1:aaaa'));

    expect(await verifyConfirm(LOCAL_SITE, own, 'email:1:bbbb', await ask())).toBe(false);
    expect(await verifyConfirm(LOCAL_SITE, { ...own, adminId: margaux.id }, 'email:1:aaaa', await ask())).toBe(false);
    const answer = await ask();
    // Approving one thing must not count as "it's still me" for others.
    expect((await browser.post(verify, { response: answer })).status).toBe(403);
    expect(await verifyConfirm(LOCAL_SITE, own, 'email:1:aaaa', answer)).toBe(true);
    await db.update(passkeys).set({ counter: 0 });
    expect(await verifyConfirm(LOCAL_SITE, own, 'email:1:aaaa', answer)).toBe(false);
  });
});
