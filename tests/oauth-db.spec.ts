import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { adminSessions, admins, oauthClients, oauthGrants, oauthTokens } from '../src/db/schema';
import { listAccess } from '../src/lib/admin/access-list';
import { LIVE_SITE, LOCAL_SITE } from '../src/lib/admin/site';
import { approve, checkAuthorizeRequest } from '../src/lib/oauth/authorize';
import { resolveClient } from '../src/lib/oauth/clients';
import { verifyAccessToken } from '../src/lib/oauth/verify';
import { resetRateLimitsForTests } from '../src/lib/rate-limit';
import { POST as revokeAccess } from '../src/pages/api/admin/auth/revoke';
import { POST as decision } from '../src/pages/api/admin/oauth/decision';
import { POST as register } from '../src/pages/oauth/register';
import { POST as revoke } from '../src/pages/oauth/revoke';
import { POST as token } from '../src/pages/oauth/token';
import type { Database } from '../src/db/client';
import { people, signedIn } from './helpers-admin';
import { expect, test } from './helpers-db';
import { FakeBrowser, postForm } from './helpers-webauthn';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const CIMD = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const RESOURCE = `${LOCAL_SITE.origin}/mcp`;

test.beforeEach(() => resetRateLimitsForTests());

const newVerifier = () => randomBytes(32).toString('base64url');
const challengeFor = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

const registerClaude = async () =>
  (await new FakeBrowser().post(register, { redirect_uris: [REDIRECT], client_name: 'Bank' }, null)).body;

const query = (clientId: string, verifier: string, change: Record<string, string> = {}) =>
  new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challengeFor(verifier),
    code_challenge_method: 'S256',
    resource: RESOURCE,
    state: 'st&te',
    ...change,
  });

/** From a signed-in admin to a one-time code, through the real endpoints. */
async function connect(db: Database, change: Record<string, string> = {}) {
  const { sam } = await people(db);
  const { browser } = await signedIn(db, sam.id);
  const { client_id } = await registerClaude();
  const verifier = newVerifier();
  const answer = await browser.post(decision, { query: query(client_id, verifier, change).toString(), approve: true });
  expect(answer.status).toBe(200);
  const back = new URL(answer.body.location);
  const form = {
    grant_type: 'authorization_code',
    client_id,
    code: back.searchParams.get('code')!,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    resource: RESOURCE,
  };
  return { sam, browser, back, form, clientId: client_id as string };
}

async function connected(db: Database, change?: Record<string, string>) {
  const start = await connect(db, change);
  const { status, body } = await postForm(token, start.form);
  expect(status).toBe(200);
  const refresh = (refreshToken: string) =>
    postForm(token, { grant_type: 'refresh_token', client_id: start.clientId, refresh_token: refreshToken });
  return { ...start, tokens: body, refresh };
}

const call = (accessToken: string | null, origin = LOCAL_SITE.origin, needs: Parameters<typeof verifyAccessToken>[1] = []) =>
  verifyAccessToken(
    new Request(`${origin}/mcp`, { headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {} }),
    needs
  );

test.describe('connecting an app', () => {
  test('approve, exchange, call, refresh', async ({ db }) => {
    const { sam, back, tokens, refresh } = await connected(db);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('st&te');
    expect(back.searchParams.get('iss')).toBe(LOCAL_SITE.origin);
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 1800, scope: 'wedding:read wedding:write' });

    expect(await call(tokens.access_token)).toMatchObject({ actor: { channel: 'claude', adminId: sam.id }, name: 'Sam' });
    const next = await refresh(tokens.refresh_token);
    expect(next.status).toBe(200);
    expect(next.headers.get('cache-control')).toContain('no-store');
    expect(await call(next.body.access_token)).not.toBeInstanceOf(Response);

    const stored = JSON.stringify(await db.select().from(oauthTokens));
    for (const secret of [back.searchParams.get('code')!, tokens.access_token, tokens.refresh_token]) {
      expect(stored).not.toContain(secret);
    }
  });

  test('needs an admin session, then a recent passkey, for yes; no is sent back', async ({ db }) => {
    const { browser, clientId } = await connect(db);
    const body = { query: query(clientId, newVerifier()).toString(), approve: true };
    expect((await new FakeBrowser().post(decision, body)).status).toBe(401);
    expect((await browser.post(decision, body, 'https://claude.ai')).status).toBe(403);

    await db.update(adminSessions).set({ verifiedAt: new Date(Date.now() - 6 * 60_000) });
    expect(await browser.post(decision, body)).toMatchObject({ status: 403, body: { error: 'passkey_required' } });
    const no = new URL((await browser.post(decision, { ...body, approve: false })).body.location);
    expect(Object.fromEntries(no.searchParams)).toEqual({ error: 'access_denied', state: 'st&te', iss: LOCAL_SITE.origin });
    expect(await db.select().from(oauthGrants)).toHaveLength(1);
  });

  test('an unknown app or return address is never redirected to', async ({ db }) => {
    await people(db);
    const { client_id } = await registerClaude();
    const check = (params: URLSearchParams) => checkAuthorizeRequest(LOCAL_SITE, params, 'owner');
    const twice = query(client_id, newVerifier());
    twice.append('redirect_uri', 'https://evil.example/cb');
    for (const params of [
      query('claude-unknown', newVerifier()),
      query('https://evil.example/client.json', newVerifier()),
      query(client_id, newVerifier(), { redirect_uri: 'https://evil.example/cb' }),
      query(client_id, newVerifier(), { redirect_uri: `${REDIRECT}/` }),
      // Known, but not this client's.
      query(client_id, newVerifier(), { redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }),
      twice,
    ]) expect((await check(params)).kind).toBe('refuse');
  });

  for (const [why, change, error] of [
    ['no PKCE', { code_challenge: '' }, 'invalid_request'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['another response type', { response_type: 'token' }, 'unsupported_response_type'],
    ['another audience', { resource: 'https://evil.example/mcp' }, 'invalid_target'],
    ['only unknown scopes', { scope: 'admin' }, 'invalid_scope'],
  ] as const) {
    test(`a request with ${why} goes back as ${error}`, async ({ db }) => {
      await people(db);
      const { client_id } = await registerClaude();
      const checked = await checkAuthorizeRequest(LOCAL_SITE, query(client_id, newVerifier(), change), 'owner');
      expect(checked).toMatchObject({ kind: 'redirect' });
      const sent = new URL((checked as { location: string }).location);
      expect(sent.href.startsWith(`${REDIRECT}?`)).toBe(true);
      expect(Object.fromEntries(sent.searchParams)).toEqual({ error, state: 'st&te', iss: LOCAL_SITE.origin });
    });
  }

  test('an app known by its document connects without registering', async ({ db }) => {
    const { sam } = await people(db);
    let fetched = 0;
    const resolve = (id: string) =>
      resolveClient(id, async () => {
        fetched++;
        return { client_id: CIMD, client_name: 'x', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' };
      });
    const verifier = newVerifier();
    const checked = await checkAuthorizeRequest(LOCAL_SITE, query(CIMD, verifier, { scope: 'wedding:read offline_access' }), 'owner', resolve);
    if (checked.kind !== 'ok') throw new Error(checked.kind);
    const code = new URL(await approve(LOCAL_SITE, sam.id, checked.request)).searchParams.get('code')!;
    await resolve(CIMD);
    expect(fetched).toBe(1);
    const { body } = await postForm(token, {
      grant_type: 'authorization_code', client_id: CIMD, code, code_verifier: verifier, redirect_uri: REDIRECT, resource: RESOURCE,
    });
    expect(body.scope).toBe('wedding:read');

    await db.update(oauthClients).set({ revokedAt: new Date() });
    expect(await resolve(CIMD)).toBeNull();
    expect(await call(body.access_token)).toMatchObject({ status: 401 });
  });
});

test.describe('registration', () => {
  test('is only for the known addresses, issues no secret, and repeats itself', async ({ db }) => {
    const first = await registerClaude();
    expect(first).toMatchObject({ client_name: 'Claude', token_endpoint_auth_method: 'none', redirect_uris: [REDIRECT] });
    expect(first).not.toHaveProperty('client_secret');
    expect((await registerClaude()).client_id).toBe(first.client_id);
    for (const redirect_uris of [
      ['https://evil.example/cb'], [REDIRECT, 'https://evil.example/cb'],
      [REDIRECT, 'https://chatgpt.com/connector_platform_oauth_redirect'], ['http://localhost:3118/callback'], [], 'x', undefined,
    ]) {
      const refused = await new FakeBrowser().post(register, { redirect_uris }, null);
      expect(refused).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
    }
    expect(await db.select().from(oauthClients)).toHaveLength(1);
  });

  test('registration and token calls are rate limited', async () => {
    const statuses = [];
    for (let i = 0; i < 21; i++) statuses.push((await new FakeBrowser().post(register, {}, null)).status);
    expect(statuses.slice(19)).toEqual([400, 429]);
    const tokens = [];
    for (let i = 0; i < 121; i++) tokens.push((await postForm(token, {})).status);
    expect(tokens.slice(119)).toEqual([400, 429]);
  });
});

test.describe('codes', () => {
  test('a code used twice ends the connection it made', async ({ db }) => {
    const { form, tokens, refresh } = await connected(db);
    expect(await postForm(token, form)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await call(tokens.access_token)).toMatchObject({ status: 401 });
    expect((await refresh(tokens.refresh_token)).body.error).toBe('invalid_grant');
  });

  test('two exchanges at once give one set of tokens at most, and it is revoked', async ({ db }) => {
    const { form } = await connect(db);
    const results = await Promise.all([postForm(token, form), postForm(token, form)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    expect((await db.select().from(oauthGrants))[0].revokedAt).not.toBeNull();
  });

  for (const [why, change] of [
    ['the wrong PKCE verifier', { code_verifier: 'x'.repeat(43) }],
    ['another return address', { redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }],
    ['another client', { client_id: CIMD }],
  ] as const) {
    test(`a code with ${why} is refused and burned`, async ({ db }) => {
      const { form } = await connect(db);
      expect((await postForm(token, { ...form, ...change })).body.error).toBe('invalid_grant');
      expect((await postForm(token, form)).body.error).toBe('invalid_grant');
    });
  }

  test('a code expires, and never works as another kind of token', async ({ db }) => {
    const { form } = await connect(db);
    expect(await call(form.code)).toMatchObject({ status: 401 });
    const asRefresh = { grant_type: 'refresh_token', client_id: form.client_id, refresh_token: form.code };
    expect((await postForm(token, asRefresh)).body.error).toBe('invalid_grant');
    await db.update(oauthTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await postForm(token, form)).body.error).toBe('invalid_grant');
  });

  test('malformed token requests get the standard errors', async ({ db }) => {
    const { form } = await connect(db);
    for (const [change, status, error] of [
      [{ grant_type: 'client_credentials' }, 400, 'unsupported_grant_type'],
      [{ code_verifier: 'short' }, 400, 'invalid_request'],
      [{ client_secret: 'x' }, 401, 'invalid_client'],
      [{ resource: 'https://evil.example/mcp' }, 400, 'invalid_target'],
      [{ scope: 'admin' }, 400, 'invalid_scope'],
    ] as const) {
      expect(await postForm(token, { ...form, ...change }), error).toMatchObject({ status, body: { error } });
    }
    expect((await postForm(token, form, { Authorization: 'Basic eDp4' })).status).toBe(401);
    expect((await new FakeBrowser().post(token, form, null)).status).toBe(400);
    // None of that used up the code.
    expect((await postForm(token, form)).status).toBe(200);
  });
});

test.describe('refresh tokens', () => {
  test('an old one shown again ends the connection, new tokens included', async ({ db }) => {
    const { tokens, refresh, sam } = await connected(db);
    const second = (await refresh(tokens.refresh_token)).body;
    expect((await refresh(tokens.refresh_token)).body.error).toBe('invalid_grant');
    expect((await refresh(second.refresh_token)).body.error).toBe('invalid_grant');
    expect(await call(second.access_token)).toMatchObject({ status: 401 });
    expect((await listAccess({ adminId: sam.id, role: 'owner' })).apps).toHaveLength(0);
  });

  test('one presented by another client ends the connection', async ({ db }) => {
    const { tokens, refresh } = await connected(db);
    const stolen = { grant_type: 'refresh_token', client_id: CIMD, refresh_token: tokens.refresh_token };
    expect((await postForm(token, stolen)).body.error).toBe('invalid_grant');
    expect((await refresh(tokens.refresh_token)).body.error).toBe('invalid_grant');
  });
});

test.describe('calling /mcp', () => {
  test('without a good token the answer points at the sign-in', async ({ db }) => {
    const { tokens, browser } = await connected(db);
    const missing = (await call(null)) as Response;
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="http://localhost:1213/.well-known/oauth-protected-resource/mcp", scope="wedding:read wedding:write"'
    );
    // An admin's own cookie is no use here, and neither is a refresh token.
    expect(await call([...browser.jar.values()][0])).toMatchObject({ status: 401 });
    const refused = (await call(tokens.refresh_token)) as Response;
    expect(refused.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  test('a token is only good for the site it was issued for', async ({ db }) => {
    const { tokens } = await connected(db);
    expect(await call(tokens.access_token, LIVE_SITE.origin)).toMatchObject({ status: 401 });
    expect(await call(tokens.access_token, 'https://evil.example')).toMatchObject({ status: 404 });
  });

  test('a read-only connection is told which scope a change needs', async ({ db }) => {
    const { tokens } = await connected(db, { scope: 'wedding:read' });
    expect(await call(tokens.access_token, undefined, ['wedding:read'])).not.toBeInstanceOf(Response);
    const refused = (await call(tokens.access_token, undefined, ['wedding:write'])) as Response;
    expect(refused.status).toBe(403);
    expect(refused.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
    expect(refused.headers.get('www-authenticate')).toContain('scope="wedding:read wedding:write"');
  });

  test('access tokens expire, and end when the admin is disabled', async ({ db }) => {
    const { tokens, sam, refresh } = await connected(db);
    await db.update(admins).set({ disabledAt: new Date() }).where(eq(admins.id, sam.id));
    expect(await call(tokens.access_token)).toMatchObject({ status: 401 });
    expect((await refresh(tokens.refresh_token)).body.error).toBe('invalid_grant');
    await db.update(admins).set({ disabledAt: null });
    expect(await call(tokens.access_token)).not.toBeInstanceOf(Response);
    await db.update(oauthTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await call(tokens.access_token)).toMatchObject({ status: 401 });
  });
});

test.describe('disconnecting', () => {
  test('from the security screen', async ({ db }) => {
    const { tokens, browser, sam } = await connected(db);
    const [app] = (await listAccess({ adminId: sam.id, role: 'owner' })).apps;
    expect(app).toMatchObject({ owner: 'Sam', name: 'Claude' });
    expect((await browser.post(revokeAccess, { kind: 'app', id: app.id })).status).toBe(200);
    expect(await call(tokens.access_token)).toMatchObject({ status: 401 });
  });

  test('from the app, which learns nothing about tokens that are not its own', async ({ db }) => {
    const { tokens, clientId } = await connected(db);
    for (const fields of [{ token: 'x', client_id: clientId }, { token: tokens.access_token, client_id: CIMD }]) {
      expect(await postForm(revoke, fields)).toMatchObject({ status: 200, body: {} });
    }
    expect(await call(tokens.access_token)).not.toBeInstanceOf(Response);
    await postForm(revoke, { token: tokens.refresh_token, client_id: clientId });
    expect(await call(tokens.access_token)).toMatchObject({ status: 401 });
  });
});
