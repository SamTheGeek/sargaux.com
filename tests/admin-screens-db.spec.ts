/**
 * The admin screens and the endpoints behind them. What a change does to the
 * data belongs to `store-records-db` and `store-actions-db`; signing in belongs
 * to `admin-access-db`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { admins, emailDrafts, events, gifts, guests } from '../src/db/schema';
import { SCREENS } from '../src/lib/admin/tables';
import { createSessionToken } from '../src/lib/auth';
import { getICS } from '../src/lib/ics-store';
import { guestActions } from '../src/lib/store/actions';
import { POST as apply } from '../src/pages/api/admin/guest-actions/apply';
import { POST as preview } from '../src/pages/api/admin/guest-actions/preview';
import { POST as records } from '../src/pages/api/admin/records';
import { POST as undo } from '../src/pages/api/admin/undo';
import { people, signedIn } from './helpers-admin';
import { expect, test } from './helpers-db';
import { startRenderer, type PageRenderer } from './helpers-pages';
import { addHousehold } from './helpers-store';
import { FakeBrowser } from './helpers-webauthn';
import { addWorld } from './helpers-world';

process.env.SESSION_HMAC_SECRET ??= 'invented-for-tests';
process.env.CALENDAR_HMAC_SECRET ??= 'invented-for-tests';

const filesIn = (folder: string, ending: string) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith(ending)).sort();

function guestBrowser(guestId?: string): FakeBrowser {
  const browser = new FakeBrowser();
  browser.jar.set('sargaux_auth', createSessionToken('Ada Quill', guestId, ['nyc', 'france']));
  return browser;
}

async function adminBrowser(db: Parameters<typeof people>[0]): Promise<FakeBrowser> {
  return (await signedIn(db, (await people(db)).sam.id)).browser;
}

/** Endpoints with a different lock: a bearer token, or the passkey itself. */
const OTHER_LOCKS = ['auth/enroll.ts', 'auth/options.ts', 'auth/sign-in.ts', 'auth/sign-out.ts', 'refresh-calendars.ts', 'send-email.ts', 'send-stds.ts'];
const API = 'src/pages/api/admin';

test('every admin endpoint refuses strangers, guests and other sites', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }]);
  const browser = await adminBrowser(db);
  const files = filesIn(API, '.ts').filter((file) => !OTHER_LOCKS.includes(file));
  expect(files).toEqual(expect.arrayContaining(['records.ts', 'undo.ts', 'guest-actions/apply.ts', 'guest-actions/preview.ts']));
  for (const file of files) {
    const routes = (await import(`../${API}/${file}`)) as Record<string, APIRoute>;
    const methods = Object.keys(routes).filter((name) => /^[A-Z]+$/.test(name));
    expect(methods, `${file} only takes POST`).toEqual(['POST']);
    expect((await new FakeBrowser().post(routes.POST, {})).status, `${file}, no session`).toBe(401);
    expect((await guestBrowser(ada.id).post(routes.POST, {})).status, `${file}, guest`).toBe(401);
    for (const origin of ['https://sargaux.example', null]) {
      expect((await browser.post(routes.POST, {}, origin)).status, `${file}, from ${origin}`).toBe(403);
    }
  }
});

test.describe('pages', () => {
  // Loading Astro takes a few seconds, so these share it.
  test.describe.configure({ mode: 'serial', timeout: 120_000 });
  let pages: PageRenderer;
  test.beforeAll(async ({ workerDb: _ }) => {
    pages = await startRenderer();
  });
  test.afterAll(() => pages.close());

  test('every admin page shows nothing without an admin session', async ({ db }) => {
    const { ids } = await addWorld(db);
    const strangers = [new FakeBrowser(), guestBrowser(ids.guests)];
    for (const file of filesIn('src/pages/admin', '.astro')) {
      const path = `/admin/${file}`.replace(/(\/index)?\.astro$/, '').replace('[table]', 'guests').replace('[id]', ids.guests);
      for (const browser of strangers) {
        const response = await pages.open(`admin/${file}`, browser, path, { table: 'guests', id: ids.guests });
        const html = await response.text();
        if (response.status === 302) expect(response.headers.get('location'), file).toMatch(/^\/admin(\?|$)/);
        else expect(response.status, file).toBe(200);
        // The menu is only for admins, and so is everything about a guest.
        expect(html, file).not.toMatch(/admin-menu|Quill|Private note/);
      }
    }
  });

  test('a viewer gets the Security page, with only their own things, and nothing else', async ({ db }) => {
    const { ids } = await addWorld(db);
    await people(db);
    const guest = await addHousehold(db, [{ firstName: 'Ines', lastName: 'Vale' }]);
    const [viewer] = await db.insert(admins).values({ name: 'Ines Vale', role: 'viewer', guestId: guest.guests[0].id, webauthnUserId: new Uint8Array(32) }).returning();
    const { browser } = await signedIn(db, viewer.id);
    for (const file of filesIn('src/pages/admin', '.astro')) {
      if (file === 'enroll.astro' || file === 'security.astro') continue;
      const path = `/admin/${file}`.replace(/(\/index)?\.astro$/, '').replace('[table]', 'guests').replace('[id]', ids.guests);
      const response = await pages.open(`admin/${file}`, browser, path, { table: 'guests', id: ids.guests });
      expect(response.status, file).toBe(302);
      expect(response.headers.get('location'), file).toMatch(file === 'index.astro' ? /^\/admin\/security$/ : /^\/admin\?/);
    }
    const html = await (await pages.open('admin/security.astro', browser, '/admin/security')).text();
    expect(html).toContain('Hello, Ines Vale');
    expect(html).toContain('/mcp');
    expect(html).not.toMatch(/admin-menu|aria-label="Admin"|Sam|Margaux|Quill|data-add-viewer|data-remove-viewer/);

    const owner = await (await pages.open('admin/security.astro', await adminBrowser(db), '/admin/security')).text();
    expect(owner).toContain(`data-add-viewer="${ids.guests}"`);
    expect(owner).toContain(`data-remove-viewer="${viewer.id}"`);
  });

  test('no admin page is cached by the CDN', () => {
    expect(readFileSync('astro.config.mjs', 'utf8')).not.toMatch(/['"]\/(api\/)?admin/);
  });

  test('every screen opens, on an empty database too', async ({ db }) => {
    const browser = await adminBrowser(db);
    const open = async (file: string, path: string, params?: Record<string, string>) => {
      const response = await pages.open(`admin/${file}`, browser, path, params);
      return { status: response.status, html: await response.text(), location: response.headers.get('location') };
    };
    const lists = filesIn('src/pages/admin', '.astro').filter((file) => !file.includes('[') && file !== 'enroll.astro');
    const openLists = async () => {
      for (const file of lists) {
        const page = await open(file, '/admin/x');
        expect(page.status, file).toBe(200);
        // A tab that is turned off still opens from a link, but isn't in the menu.
        const off = /^(files|planning\/)/.test(file);
        expect(page.html, `${file} has the menu`).toContain('aria-label="Admin"');
        expect(page.html.includes('aria-current="page"'), `${file} has its place marked`).toBe(!off);
      }
    };
    await openLists();

    const { ids } = await addWorld(db);
    await openLists();
    const own: Record<string, string> = { guests: 'guests', households: 'households', events: 'events', planningPages: 'planning', siteText: 'text' };
    for (const [table, id] of Object.entries(ids)) {
      expect((await open('data/[table]/index.astro', `/admin/data/${table}`, { table })).status, table).toBe(table === 'siteText' ? 302 : 200);
      const generic = await open('data/[table]/[id].astro', `/admin/data/${table}/${id}`, { table, id });
      if (own[table]) expect(generic.location).toBe(`/admin/${own[table]}/${id}`);
      const file = own[table] ? `${own[table]}/[id].astro` : 'data/[table]/[id].astro';
      for (const [rowId, status] of [[id, 200], [crypto.randomUUID(), 404], ['nonsense', 404]] as const) {
        const page = await open(file, '/admin/x', { table, id: rowId });
        expect(page.status, `${table} ${rowId}`).toBe(status);
        if (status === 200) expect(page.html, table).toContain(`data-record="${table}"`);
      }
      if (SCREENS[table as keyof typeof SCREENS].canCreate === false || table === 'households') continue;
      expect((await open(file, '/admin/x', { table, id: 'new' })).html, `new ${table}`).toContain('>Add</button>');
    }
    expect((await open('data/[table]/index.astro', '/admin/data/admins', { table: 'admins' })).status).toBe(404);

    const [draft] = await db.insert(emailDrafts).values({ wedding: 'france', subject: 'Trains', body: 'At noon', contentHash: 'x', channel: 'claude', recipientGuestIds: [ids.guests] }).returning();
    const email = await open('email/[id].astro', '/admin/x', { id: draft.id });
    expect(email.status).toBe(200);
    expect(email.html).toMatch(/href="\/admin\/email" aria-current="page"/);
    expect(email.html).toContain('invited to France');
    expect((await open('email/[id].astro', '/admin/x', { id: crypto.randomUUID() })).status).toBe(404);
  });

  test('people working the wedding and test guests are never listed as awaiting a reply', async ({ db }) => {
    const { quills } = await addWorld(db);
    const browser = await adminBrowser(db);
    const waiting = async (wedding: string) => {
      const html = await (await pages.open('admin/rsvps/index.astro', browser, `/admin/rsvps?wedding=${wedding}`)).text();
      return html.split('id="waiting"')[1].split('<h2')[0];
    };
    expect(await waiting('nyc')).toContain('Ada Quill');
    const france = await waiting('france');
    expect(france).toContain('Cy Marrow');
    expect(france).not.toMatch(/Quill|Fern Lens|Bolt Tester/);

    // A withdrawn invitation is not waiting either.
    await db.update(guests).set({ disabledNycAt: new Date() }).where(eq(guests.householdId, quills.id));
    expect(await waiting('nyc')).not.toContain('Quill');
  });

  test('Housing offers nights for everyone coming, and nobody else', async ({ db }) => {
    const { ids } = await addWorld(db);
    const html = await (await pages.open('admin/housing.astro', await adminBrowser(db), '/admin/housing')).text();
    const offered = [...html.matchAll(/<label[^>]* data-field="([^"]{36})"/g)].map((match) => match[1]);
    expect(offered).toEqual([ids.guests]);
  });

  test('the Gifts page has a card per household, agrees with the overview, and shows what guests wrote as text', async ({ db }) => {
    const { ids } = await addWorld(db);
    await db.update(gifts).set({ guestNote: '<img src=x onerror=alert(1)>' }).where(eq(gifts.id, ids.gifts));
    const browser = await adminBrowser(db);
    const html = await (await pages.open('admin/gifts.astro', browser, '/admin/gifts')).text();
    expect(html.match(/data-card=/g)).toHaveLength(1);
    expect(html).toContain('New York thank-yous to send (1)');
    expect(html).toContain('&lt;img src=x');
    expect(html).not.toContain('<img src=x');
    expect(await (await pages.open('admin/index.astro', browser, '/admin')).text()).toContain('1 thank-you to write');
  });

  test('More is marked only on the pages inside it', async ({ db }) => {
    await addWorld(db);
    const browser = await adminBrowser(db);
    const marked = async (file: string) => (await (await pages.open(`admin/${file}`, browser, '/admin/x')).text()).includes('data-current');
    expect(await marked('history.astro')).toBe(true);
    expect(await marked('housing.astro')).toBe(false);
  });

  test('guest filters', async ({ db }) => {
    await addWorld(db);
    const browser = await adminBrowser(db);
    const names = async (query: string) => {
      const html = await (await pages.open('admin/guests/index.astro', browser, `/admin/guests?${query}`)).text();
      return [...html.matchAll(/<a href="\/admin\/guests\/[^"]{36}">([^<]+)</g)].map((match) => match[1]).sort();
    };
    expect(await names('')).toHaveLength(5);
    expect(await names('wedding=france&reply=coming')).toEqual(['Ada Quill']);
    expect(await names('wedding=france&reply=declined')).toEqual(['Bo Quill']);
    expect(await names('wedding=france&reply=waiting')).toEqual(['Cy Marrow']);
    expect(await names('group=Neighbors')).toEqual(['Ada Quill']);
  });
});

test('one edit at a time: a page opened before the last change is told so', async ({ db }) => {
  const browser = await adminBrowser(db);
  const added = await browser.post(records, { op: 'create', table: 'gifts', values: { name: 'Candles' } });
  expect(added).toMatchObject({ status: 200, body: { id: expect.any(String), batchId: expect.any(String) } });
  const { id } = added.body;
  const opened = async () => (await db.select().from(gifts).where(eq(gifts.id, id)))[0].updatedAt.toISOString();
  const first = await opened();
  const edit = { op: 'update', table: 'gifts', id, updatedAt: first };
  expect((await browser.post(records, { ...edit, values: { source: 'Shop' } })).status).toBe(200);
  const late = await browser.post(records, { ...edit, values: { name: 'Lamps' } });
  expect(late).toMatchObject({ status: 409, body: { error: 'stale', message: expect.stringMatching(/reload|changed/i) } });
  expect((await browser.post(records, { ...edit, updatedAt: undefined, values: { name: 'Lamps' } })).status).toBe(400);
  // Messages use the words on the form, not column names.
  const wrong = await browser.post(records, { ...edit, updatedAt: await opened(), values: { receivedDate: 'soon' } });
  expect(wrong.status).toBe(400);
  expect(wrong.body.message).not.toContain('receivedDate');
  expect((await browser.post(records, { op: 'update', table: 'admins', id, updatedAt: first, values: { name: 'x' } })).status).toBe(400);
});

test('cancelling an event asks first, updates calendars, and can be undone', async ({ db }) => {
  const before = { ...process.env };
  process.env.CALENDAR_TEST_MODE = 'true';
  process.env.FEATURE_GLOBAL_POSTGRES_BACKEND = 'true';
  try {
    const { ids } = await addWorld(db);
    const browser = await adminBrowser(db);
    const row = async () => (await db.select().from(events).where(eq(events.id, ids.events)))[0];
    const cancel = { op: 'update', table: 'events', id: ids.events, updatedAt: (await row()).updatedAt.toISOString(), values: { showOnWebsite: false } };
    const asked = await browser.post(records, cancel);
    expect(asked).toMatchObject({ status: 409, body: { error: 'confirm', question: { summary: expect.stringMatching(/^Cancel “Ceremony”/) } } });
    expect(asked.body.question.warnings[0]).toContain('1 guest said yes');
    expect((await browser.post(records, { ...cancel, code: 'guessed' })).status).toBe(409);
    expect((await row()).showOnWebsite).toBe(true);

    const done = await browser.post(records, { ...cancel, code: asked.body.question.code });
    expect(done).toMatchObject({ status: 200, body: { warnings: [] } });
    expect((await row()).showOnWebsite).toBe(false);
    expect(await getICS(ids.guests)).not.toContain('Ceremony');

    expect((await browser.post(undo, { batchId: done.body.batchId })).status).toBe(200);
    expect((await row()).showOnWebsite).toBe(true);
    expect(await getICS(ids.guests)).toContain('Ceremony');
  } finally {
    for (const name of ['CALENDAR_TEST_MODE', 'FEATURE_GLOBAL_POSTGRES_BACKEND']) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});

test('renaming or removing a guest asks first, but a note just saves', async ({ db }) => {
  const { guests: [ada] } = await addHousehold(db, [{ firstName: 'Ada', lastName: 'Quill' }]);
  const browser = await adminBrowser(db);
  const change = { table: 'guests', id: ada.id, updatedAt: ada.updatedAt.toISOString() };
  for (const wide of [{ op: 'update', values: { firstName: 'Adele' } }, { op: 'update', values: { aka: ['Addie'] } }, { op: 'remove' }]) {
    expect((await browser.post(records, { ...change, ...wide })).body.error).toBe('confirm');
  }
  expect((await browser.post(records, { ...change, op: 'update', values: { notes: 'Likes jazz' } })).status).toBe(200);
});

test('a guest action needs the code from its own preview, and is signed by the admin', async ({ db }) => {
  const { ids } = await addWorld(db);
  const { sam } = await people(db);
  const browser = await adminBrowser(db);
  const input = { action: 'rsvp.reset', guestIds: [ids.guests], wedding: 'france' };
  const { body } = await browser.post(preview, { input });
  expect(body.question).toMatchObject({ summary: expect.any(String), code: expect.any(String) });
  expect(body.question.lines[0]).toMatchObject({ before: expect.stringContaining('coming'), after: 'no reply' });
  expect((await browser.post(apply, { input })).status).toBe(400);
  expect((await browser.post(apply, { input, code: 'guessed' })).status).toBe(409);
  const done = await browser.post(apply, { input, code: body.question.code });
  expect(done.status).toBe(200);
  // Someone else's change since the preview makes its code useless.
  const again = await browser.post(preview, { input: { ...input, action: 'guest.disable', wedding: undefined, weddings: ['nyc'] } });
  await guestActions.apply({ action: 'guest.disable', guestIds: [ids.guests], weddings: ['nyc'] }, { channel: 'admin', adminId: sam.id });
  expect((await browser.post(apply, { input: { action: 'guest.disable', guestIds: [ids.guests], weddings: ['nyc'] }, code: again.body.question.code })).status).toBeGreaterThanOrEqual(400);
  // Bad input is explained, not a crash.
  expect((await browser.post(preview, { input: { action: 'rsvp.reset', guestIds: ['x'], wedding: 'france' } })).status).toBe(400);
});
