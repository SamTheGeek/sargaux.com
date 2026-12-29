/** Two admins, and a shortcut to a signed-in browser. */
import { expect } from '@playwright/test';
import type { Database } from '../src/db/client';
import { ensureAdmins, createEnrollmentLink } from '../src/lib/admin/enrollment';
import { LOCAL_SITE } from '../src/lib/admin/site';
import { POST as enroll } from '../src/pages/api/admin/auth/enroll';
import { POST as options } from '../src/pages/api/admin/auth/options';
import { POST as signIn } from '../src/pages/api/admin/auth/sign-in';
import { FakeBrowser, SoftwarePasskey, type Faults } from './helpers-webauthn';

export async function people(db: Database) {
  const [sam, margaux] = await ensureAdmins(db);
  return { sam, margaux };
}

export async function linkToken(db: Database, adminId: string): Promise<string> {
  const link = await createEnrollmentLink(db, LOCAL_SITE, adminId, null);
  return new URL(link!.link).hash.slice(1);
}

/** Runs the whole enrollment; returns the final response. */
export async function tryEnroll(token: string, passkey = new SoftwarePasskey(), faults: Faults = {}) {
  const browser = new FakeBrowser();
  const start = await browser.post(options, { purpose: 'enroll', token });
  if (start.status !== 200) return { ...start, browser };
  const response = passkey.create(start.body, faults);
  return { ...(await browser.post(enroll, { token, response, label: 'Test' })), browser };
}

export async function trySignIn(browser: FakeBrowser, passkey: SoftwarePasskey, faults: Faults = {}) {
  const start = await browser.post(options, { purpose: 'sign-in' });
  return browser.post(signIn, { response: passkey.get(start.body, faults) });
}

export async function signedIn(db: Database, adminId: string) {
  const passkey = new SoftwarePasskey();
  expect((await tryEnroll(await linkToken(db, adminId), passkey)).status).toBe(200);
  const browser = new FakeBrowser();
  expect((await trySignIn(browser, passkey)).status).toBe(200);
  return { browser, passkey };
}
