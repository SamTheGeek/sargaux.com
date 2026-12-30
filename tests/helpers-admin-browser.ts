/** A browser already signed in to `/admin`, on the browser suite's own database. */
import { randomBytes } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { test as base, type Page } from '@playwright/test';
import { connect, type Database } from '../src/db/client';
import { admins, adminSessions, passkeys } from '../src/db/schema';
import { LOCAL_SITE } from '../src/lib/admin/site';
import { hashToken, newToken } from '../src/lib/admin/tokens';
import { e2eDatabaseUrl } from './backend';

export const test = base.extend<{ db: Database; admin: Page }>({
  baseURL: LOCAL_SITE.origin,
  actionTimeout: 10_000,
  db: async ({}, use) => {
    const { db, pool } = connect(e2eDatabaseUrl(), 1);
    await use(db);
    await pool.end();
  },
  // Signing in with a passkey is tested in `admin-security.spec.ts`.
  admin: async ({ db, page, context }, use) => {
    const [admin] = await db.insert(admins).values({ name: 'Tester', role: 'owner', webauthnUserId: new Uint8Array(randomBytes(32)) }).returning();
    const passkeyId = newToken();
    await db.insert(passkeys).values({ id: passkeyId, adminId: admin.id, rpId: LOCAL_SITE.rpId, publicKey: new Uint8Array(1), label: 'Test', deviceType: 'singleDevice', backedUp: false });
    const token = newToken();
    await db.insert(adminSessions).values({ adminId: admin.id, passkeyId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3_600_000) });
    await context.addCookies([{ name: 'sargaux_admin', value: token, url: LOCAL_SITE.origin }]);
    await use(page);
  },
});

export const violations = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations;
export { expect } from '@playwright/test';
