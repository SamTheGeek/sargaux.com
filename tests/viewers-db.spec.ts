/**
 * People who may look at guests and RSVPs, and what they can and can't reach.
 * The database login's own limits are in `db-roles-db`, and the admin pages in
 * `admin-screens-db`.
 */
import { readdirSync } from 'node:fs';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import * as s from '../src/db/schema';
import type { Database } from '../src/db/client';
import { getAdminSession, getSignedInPerson } from '../src/lib/admin/session';
import { LOCAL_SITE } from '../src/lib/admin/site';
import { hashToken } from '../src/lib/admin/tokens';
import { listCandidates } from '../src/lib/admin/viewers';
import { ASSUMPTION_KEYS, DEFAULT_ASSUMPTIONS } from '../src/lib/budget/assumptions';
import { closeMcpDb } from '../src/lib/mcp/db';
import { approve, checkAuthorizeRequest } from '../src/lib/oauth/authorize';
import { verifyAccessToken } from '../src/lib/oauth/verify';
import { resetRateLimitsForTests } from '../src/lib/rate-limit';
import * as store from '../src/lib/store/postgres';
import { POST as link } from '../src/pages/api/admin/auth/link';
import { POST as options } from '../src/pages/api/admin/auth/options';
import { POST as revoke } from '../src/pages/api/admin/auth/revoke';
import { POST as viewerRoute } from '../src/pages/api/admin/auth/viewer';
import { POST as token } from '../src/pages/oauth/token';
import { people, signedIn, tryEnroll, trySignIn } from './helpers-admin';
import { connectApp, expect, FakeApp, test } from './helpers-mcp';
import { addEvents, addHousehold, reply } from './helpers-store';
import { FakeBrowser, postForm, SoftwarePasskey } from './helpers-webauthn';

const SECRET = 'Keep this quiet';

/** Invented people. Everything a viewer must never see contains `SECRET`. */
async function setUp(db: Database) {
  await db.insert(s.budgetAssumptions).values(ASSUMPTION_KEYS.map((key) => ({ key, value: DEFAULT_ASSUMPTIONS[key], label: key })));
  await addHousehold(db, [
    { firstName: 'Samuel', lastName: 'Gross', email: 'sam@example.com' },
    { firstName: 'Margaux', lastName: 'Ancel', email: 'margaux@example.com' },
  ]);
  const { sam, margaux } = await people(db);
  const events = await addEvents(db);
  const home = await addHousehold(db, [
    { firstName: 'Odile', lastName: 'Fournel', email: 'odile@example.com', dietary: 'No nuts', groups: ['Neighbors'], notes: SECRET },
    { firstName: 'Bastien', lastName: 'Fournel' },
    { firstName: 'Lou', lastName: 'Fournel', isBaby: true },
  ], SECRET, { mailingAddress: '1 Rue Inventée' });
  const other = await addHousehold(db, [{ firstName: 'Wren', lastName: 'Halloway' }]);
  const crew = await addHousehold(db, [{ firstName: 'Pat', lastName: 'Lens', isStaff: true }, { firstName: 'Robot', lastName: 'One', isTest: true }]);
  const parents = await addHousehold(db, [{ firstName: 'Ines', lastName: 'Vale', email: 'ines@example.com' }]);
  const [viewer] = await db.insert(s.admins).values({ name: 'Ines Vale', role: 'viewer', guestId: parents.guests[0].id, webauthnUserId: new Uint8Array(32) }).returning();

  const nights = await db.insert(s.days).values([
    { wedding: 'france', name: 'Friday', date: '2027-05-28', bedCap: 40, notes: SECRET },
    { wedding: 'france', name: 'Saturday', date: '2027-05-29', bedCap: 40 },
    { wedding: 'france', name: 'Sunday', date: '2027-05-30' },
  ]).returning();
  await db.insert(s.expenses).values([
    ...nights.slice(0, 2).map((day) => ({ wedding: 'france' as const, name: `${SECRET} rooms`, dayId: day.id, pricingRule: 'Per housed guest' as const })),
    { wedding: 'france', name: `${SECRET} tent`, unitPrice: 98765 },
  ]);
  await db.insert(s.gifts).values({ name: SECRET });

  const owner = await connectApp(db, sam.id);
  const app = await connectApp(db, viewer.id, 'claude', ['guests:read']);
  return { sam, margaux, viewer, events, home, other, crew, parents, owner, app };
}

const names = (answer: { rows: { name: string }[] }) => answer.rows.map((row) => row.name);

test.beforeEach(() => resetRateLimitsForTests());

test.describe('what a viewer’s app can see', () => {
  test('six tools that only look, and no sign that there are others', async ({ db }) => {
    const { app, viewer } = await setUp(db);
    const { tools } = (await app.request('tools/list')).body.result;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
      'find_guests', 'get_household', 'rsvp_summary', 'list_awaiting_reply', 'event_headcount', 'room_payments',
    ]);
    expect(tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint)).toBe(true);
    const about = JSON.stringify((await app.request('server/discover')).body) + JSON.stringify(tools);
    expect(about).not.toMatch(/budget|gift|history|vendor|expense|website text|wedding:(read|write)/i);
    for (const name of ['get_budget', 'edit_guest', 'list_email_drafts', 'send_test_email', 'read_notes', 'find_site_text', 'edit_site_text']) {
      const refused = await app.request('tools/call', { name, arguments: {} });
      expect(refused.body.error, name).toMatchObject({ code: -32602 });
      expect(refused.headers.get('www-authenticate')).toBeNull();
    }
    // An admin's kind of connection is no use to a viewer, whoever gave it out.
    expect((await (await connectApp(db, viewer.id)).request('tools/list')).status).toBe(401);
  });

  test('staff and test guests don’t exist, and contact details come a few at a time', async ({ db }) => {
    const { app, crew, home } = await setUp(db);
    expect(names(await app.tool('find_guests'))).toEqual(['Margaux Ancel', 'Bastien Fournel', 'Lou Fournel', 'Odile Fournel', 'Samuel Gross', 'Wren Halloway', 'Ines Vale']);
    expect((await app.tool('find_guests', { ids: crew.guests.map((guest) => guest.id) })).total).toBe(0);
    expect((await app.tool('find_guests', { search: 'Lens' })).total).toBe(0);
    expect((await app.tool('get_household', { householdId: crew.id })).isError).toBe(true);

    const [odile] = (await app.tool('find_guests', { search: 'odile', includeContact: true })).rows;
    expect(odile).toMatchObject({ groups: ['Neighbors'], contact: { email: 'odile@example.com', mailingAddress: '1 Rue Inventée' } });
    expect((await app.tool('find_guests', { includeContact: true })).isError).toBe(true);
    const crowd = await addHousehold(db, Array.from({ length: 26 }, (_, i) => ({ firstName: `Guest${i}`, lastName: 'Crowd' })));
    expect((await app.tool('find_guests', { search: 'crowd', includeContact: true })).isError).toBe(true);
    expect((await app.tool('get_household', { householdId: crowd.id, includeContact: true })).isError).toBe(true);
    expect((await app.tool('get_household', { householdId: crowd.id })).members).toHaveLength(26);
    // Marked as a test only by name, as on the login.
    await db.insert(s.guests).values({ householdId: home.id, firstName: 'Alex', lastName: 'Rivera', invitedNyc: true });
    expect((await app.tool('find_guests', { search: 'rivera' })).total).toBe(0);
  });

  test('answers, nights and rooms, but no message, note, label or other money', async ({ db }) => {
    const { app, owner, home, other, events } = await setUp(db);
    const [odile, bastien, lou] = home.guests;
    await owner.tool('record_rsvp', {
      wedding: 'france',
      receivedVia: 'phone',
      answers: [
        { guestId: odile.id, attending: true, eventIds: [events.Ceremony], stayingFriday: true, stayingSaturday: true },
        { guestId: bastien.id, attending: false },
        { guestId: lou.id, attending: true, stayingFriday: true, stayingSaturday: true },
      ],
    });
    await store.submitRSVP(other.guests[0].id, reply('france', [[other.guests[0], true]], [], { message: SECRET }));
    expect(await db.select().from(s.rsvpSubmissions).where(eq(s.rsvpSubmissions.message, SECRET))).toHaveLength(1);
    await db.update(s.rsvpSubmissions).set({ notes: SECRET });
    await db.update(s.guests).set({ roomPaid: 50, roomPaidOn: '2026-12-01' }).where(eq(s.guests.id, odile.id));

    const night = DEFAULT_ASSUMPTIONS.nightlyRepayment;
    const household = await app.tool('get_household', { householdId: home.id });
    const member = (id: string) => household.members.find((one: { id: string }) => one.id === id);
    expect(member(odile.id)).toMatchObject({
      rsvp: { nyc: 'awaiting reply', france: 'attending' },
      answers: [{ wedding: 'france', attending: true, events: ['Ceremony'], nights: { friday: true, saturday: true } }],
      room: { owesEuros: night * 2, paidEuros: 50, paidOn: '2026-12-01' },
      guestWrote: { dietary: 'No nuts' },
    });
    expect(member(bastien.id).answers).toMatchObject([{ attending: false, events: [] }]);
    expect(member(lou.id)).not.toHaveProperty('room');
    expect(member(odile.id)).not.toHaveProperty('contact');

    const rooms = await app.tool('room_payments');
    expect(rooms).toMatchObject({ pricePerPerson: { friday: night, saturday: night }, received: 50, stillToPay: night * 2 - 50 });
    expect((await app.tool('room_payments', { show: 'to pay' })).households.rows).toMatchObject([{ householdId: home.id }]);
    expect((await app.tool('room_payments', { show: 'nights not said yet' })).households.rows).toMatchObject([
      { householdId: other.id, people: [{ nights: 'Not said yet' }] },
    ]);

    const everything = [household, rooms, await app.tool('find_guests')];
    for (const wedding of ['nyc', 'france']) {
      for (const name of ['rsvp_summary', 'list_awaiting_reply', 'event_headcount']) everything.push(await app.tool(name, { wedding }));
    }
    expect(JSON.stringify(everything)).not.toMatch(new RegExp(`${SECRET}|98765|Cancelled walk`));
  });

  test('the numbers match what an admin is told', async ({ db }) => {
    const { app, owner, home, other, events } = await setUp(db);
    await owner.tool('record_rsvp', {
      wedding: 'france',
      receivedVia: 'phone',
      answers: [
        { guestId: home.guests[0].id, attending: true, stayingFriday: true },
        { guestId: home.guests[1].id, attending: false },
        { guestId: home.guests[2].id, attending: true },
      ],
    });
    // Said no before the move from Notion, with no reply on record.
    await db.update(s.guests).set({ notionRsvpStatus: 'Declined' }).where(eq(s.guests.id, other.guests[0].id));
    for (const wedding of ['nyc', 'france']) {
      const [mine, theirs] = [await app.tool('rsvp_summary', { wedding }), await owner.tool('rsvp_summary', { wedding })];
      for (const key of ['invited', 'attending', 'declined', 'awaitingReply']) expect(mine[key], `${wedding} ${key}`).toMatchObject({ people: theirs[key].people });
      expect((await app.tool('list_awaiting_reply', { wedding })).people).toBe((await owner.tool('list_awaiting_reply', { wedding })).people);
      const heads = async (from: FakeApp) =>
        (await from.tool('event_headcount', { wedding })).events
          // Only admins see cancelled events.
          .filter((event: { id: string }) => event.id !== events['Cancelled walk'])
          .map((event: { id: string; attending: { adults: number; babies: number } }) => [event.id, event.attending.adults, event.attending.babies]);
      expect((await heads(app)).sort()).toEqual((await heads(owner)).sort());
    }
  });

  test('a withdrawn invitation looks like one that was never sent', async ({ db }) => {
    const { app, owner, other, events } = await setUp(db);
    const [wren] = other.guests;
    await owner.tool('record_rsvp', { wedding: 'france', receivedVia: 'phone', answers: [{ guestId: wren.id, attending: true, eventIds: [events.Ceremony], stayingFriday: true }] });
    expect(await app.tool('rsvp_summary', { wedding: 'france' })).toMatchObject({ attending: { people: 1 }, staying: { friday: 1 } });
    await db.update(s.guests).set({ disabledFranceAt: new Date(), roomPaid: 75 }).where(eq(s.guests.id, wren.id));

    const [member] = (await app.tool('get_household', { householdId: other.id })).members;
    expect(member).toMatchObject({ rsvp: { france: 'not invited' }, answers: [] });
    expect(member).not.toHaveProperty('room');
    expect((await app.tool('find_guests', { wedding: 'france', search: 'wren' })).total).toBe(0);
    expect(await app.tool('rsvp_summary', { wedding: 'france' })).toMatchObject({ attending: { people: 0 }, staying: { friday: 0 } });
    expect((await app.tool('room_payments')).received).toBe(0);
    const heads = await app.tool('event_headcount', { wedding: 'france' });
    expect(heads.events.every((event: { attending: { people: number } }) => event.attending.people === 0)).toBe(true);
  });

  test('without the viewers’ own login it does nothing, and the admins’ login won’t do', async ({ db, mcpLogin, viewerLogin }) => {
    const { app } = await setUp(db);
    try {
      for (const url of [undefined, mcpLogin, process.env.DATABASE_URL]) {
        await closeMcpDb();
        if (url) process.env.DATABASE_URL_VIEWER = url;
        else delete process.env.DATABASE_URL_VIEWER;
        const answer = await app.tool('find_guests');
        expect(answer.isError).toBe(true);
        expect(answer).not.toHaveProperty('rows');
        expect(answer.error).not.toContain('get_history');
      }
    } finally {
      await closeMcpDb();
      process.env.DATABASE_URL_VIEWER = viewerLogin;
    }
    expect((await app.tool('find_guests')).isError).toBe(false);
  });
});

test('a viewer’s app gets the viewer permission whatever it asks for, now and when it refreshes', async ({ db }) => {
  const { sam, viewer } = await setUp(db);
  const verifier = 'v'.repeat(43);
  const resource = `${LOCAL_SITE.origin}/mcp`;
  const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
  await db.insert(s.oauthClients).values({ id: 'app', name: 'Claude', registration: 'dcr', app: 'claude', redirectUris: [redirect_uri] });
  const params = new URLSearchParams({
    response_type: 'code', client_id: 'app', redirect_uri, resource, state: 'x', scope: 'wedding:read wedding:write',
    code_challenge: Buffer.from(hashToken(verifier), 'hex').toString('base64url'), code_challenge_method: 'S256',
  });
  const checked = await checkAuthorizeRequest(LOCAL_SITE, params, 'viewer');
  if (checked.kind !== 'ok') throw new Error(checked.kind);
  const code = new URL(await approve(LOCAL_SITE, viewer.id, checked.request)).searchParams.get('code')!;
  const first = await postForm(token, { grant_type: 'authorization_code', client_id: 'app', code, code_verifier: verifier, redirect_uri, resource });
  expect(first.body).toMatchObject({ scope: 'guests:read' });
  const next = await postForm(token, { grant_type: 'refresh_token', client_id: 'app', refresh_token: first.body.refresh_token, scope: 'wedding:read wedding:write' });
  expect(next).toMatchObject({ status: 200, body: { scope: 'guests:read' } });

  const call = () => verifyAccessToken(new Request(resource, { headers: { Authorization: `Bearer ${next.body.access_token}` } }));
  expect(await call()).toMatchObject({ role: 'viewer', scopes: ['guests:read'] });
  // Were they ever made an admin, this connection would not quietly become an admin's.
  await db.update(s.admins).set({ role: 'owner' }).where(eq(s.admins.id, viewer.id));
  expect(await call()).toMatchObject({ status: 401 });
  // Nor can an admin's request be for the viewers' permission.
  params.set('scope', 'guests:read');
  expect(await checkAuthorizeRequest(LOCAL_SITE, params, 'owner')).toMatchObject({ kind: 'redirect' });
  expect(sam.id).not.toBe(viewer.id);
});

test.describe('giving and ending access', () => {
  test('an admin picks a guest, who gets a link for a day and is not an admin', async ({ db }) => {
    const { sam, viewer, home, crew } = await setUp(db);
    const { browser } = await signedIn(db, sam.id);
    const listed = await listCandidates();
    expect(listed.filter(({ name }) => name.endsWith('Fournel'))).toMatchObject([{ name: 'Bastien Fournel', linked: false }, { name: 'Lou Fournel' }, { name: 'Odile Fournel' }]);
    expect(listed.filter(({ name }) => name.endsWith('Vale'))).toMatchObject([{ linked: true }]);
    expect(listed.filter(({ text }) => /lens|robot/i.test(text))).toEqual([]);

    const own = (await db.select().from(s.admins).where(eq(s.admins.id, sam.id)))[0].guestId;
    for (const add of [crew.guests[0].id, crew.guests[1].id, viewer.guestId, own, crypto.randomUUID()]) {
      expect((await browser.post(viewerRoute, { add })).status).toBe(400);
    }
    const made = await browser.post(viewerRoute, { add: home.guests[0].id });
    expect(made).toMatchObject({ status: 200, body: { minutes: 1440 } });
    const { passkey, result } = await enrollWith(made.body.link);
    expect(result.status).toBe(200);

    const theirs = new FakeBrowser();
    expect((await trySignIn(theirs, passkey)).status).toBe(200);
    expect(await getSignedInPerson(theirs.context('/admin'))).toMatchObject({ name: 'Odile Fournel', role: 'viewer' });
    expect(await getAdminSession(theirs.context('/admin'))).toBeNull();
    const [row] = await db.select().from(s.admins).where(eq(s.admins.guestId, home.guests[0].id));

    // Gone at once, and back again only with a new link.
    const app = await connectApp(db, row.id, 'chatgpt', ['guests:read']);
    expect((await app.tool('find_guests')).isError).toBe(false);
    expect((await browser.post(viewerRoute, { remove: sam.id })).status).toBe(404);
    expect((await browser.post(viewerRoute, { remove: row.id })).status).toBe(200);
    expect(await getSignedInPerson(theirs.context('/admin'))).toBeNull();
    expect((await app.request('tools/list')).status).toBe(401);
    const again = await browser.post(viewerRoute, { add: home.guests[0].id });
    expect(again.status).toBe(200);
    expect((await app.request('tools/list')).status).toBe(401);
    expect(await getSignedInPerson(theirs.context('/admin'))).toBeNull();
    expect((await trySignIn(new FakeBrowser(), passkey)).status).toBe(401);
    expect((await enrollWith(again.body.link)).result.status).toBe(200);
    expect((await db.select().from(s.auditLog)).map((entry) => entry.action)).toEqual(expect.arrayContaining(['access.viewer-added', 'access.viewer-removed']));
  });

  test('a viewer manages their own access and nobody else’s', async ({ db }) => {
    const { sam, viewer } = await setUp(db);
    const admin = await signedIn(db, sam.id);
    const { browser, passkey } = await signedIn(db, viewer.id);
    const session = (await getAdminSession(admin.browser.context('/admin')))!;
    const [grant] = await db.select().from(s.oauthGrants).where(eq(s.oauthGrants.adminId, sam.id));
    for (const [kind, id] of [['passkey', admin.passkey.id], ['session', session.sessionId], ['app', grant.id]]) {
      expect((await browser.post(revoke, { kind, id })).status, kind).toBe(404);
    }
    expect((await browser.post(link, { adminId: sam.id })).status).not.toBe(200);
    expect((await browser.post(link, { adminId: viewer.id })).body).toMatchObject({ minutes: 15 });
    // Approving an email starts here, so only "it's still me" is theirs to confirm.
    expect((await browser.post(options, { purpose: 'confirm', subject: 'email:1:aaaa' })).status).toBe(403);
    expect((await browser.post(options, { purpose: 'confirm' })).status).toBe(200);

    const [app] = await db.select().from(s.oauthGrants).where(eq(s.oauthGrants.adminId, viewer.id));
    expect((await browser.post(revoke, { kind: 'app', id: app.id })).status).toBe(200);
    expect((await browser.post(revoke, { kind: 'passkey', id: passkey.id })).status).toBe(200);
    expect(await getAdminSession(admin.browser.context('/admin'))).not.toBeNull();
  });

  test('every other admin endpoint is closed to a viewer', async ({ db }) => {
    const { viewer } = await setUp(db);
    const { browser } = await signedIn(db, viewer.id);
    const open = ['auth/enroll.ts', 'auth/link.ts', 'auth/options.ts', 'auth/revoke.ts', 'auth/sign-in.ts', 'auth/sign-out.ts', 'auth/verify.ts', 'oauth/decision.ts'];
    const bearer = ['refresh-calendars.ts', 'send-email.ts', 'send-stds.ts'];
    const folder = 'src/pages/api/admin';
    const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && ![...open, ...bearer].includes(file));
    expect(files).toEqual(expect.arrayContaining(['auth/viewer.ts', 'email/approve.ts', 'records.ts']));
    for (const file of files) {
      const { POST } = (await import(`../${folder}/${file}`)) as { POST: APIRoute };
      expect((await browser.post(POST, {})).status, file).toBe(401);
    }
  });
});

async function enrollWith(url: string) {
  const passkey = new SoftwarePasskey();
  return { passkey, result: await tryEnroll(new URL(url).hash.slice(1), passkey) };
}
