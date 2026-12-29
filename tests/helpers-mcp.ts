/** Calls `/mcp` as a connected app, on a real restricted login. */
import { oauthClients, oauthGrants, oauthTokens } from '../src/db/schema';
import type { Database } from '../src/db/client';
import { LOCAL_SITE } from '../src/lib/admin/site';
import { hashToken, newToken } from '../src/lib/admin/tokens';
import type { EmailPayload } from '../src/lib/email';
import { closeMcpDb } from '../src/lib/mcp/db';
import { handleMcp } from '../src/lib/mcp/server';
import type { App, Scope } from '../src/lib/oauth/config';
import { test as base } from './helpers-db';
import { asRole } from './helpers-role';

export { expect } from './helpers-db';

/** Points a setting at a real login made by one of the files in scripts/sql/. */
async function withLogin(db: Database, setting: 'DATABASE_URL_MCP' | 'DATABASE_URL_VIEWER', file: string, use: (url: string) => Promise<void>) {
  const previous = process.env[setting];
  await asRole(db, file, async (_db, _role, url) => {
    process.env[setting] = url;
    try {
      await use(url);
    } finally {
      await closeMcpDb();
      if (previous === undefined) delete process.env[setting];
      else process.env[setting] = previous;
    }
  });
}

/** Both of the MCP server's logins, for the whole worker. */
export const test = base.extend<object, { mcpLogin: string; viewerLogin: string }>({
  mcpLogin: [({ workerDb }, use) => withLogin(workerDb, 'DATABASE_URL_MCP', 'mcp-role.sql', use), { scope: 'worker', auto: true }],
  viewerLogin: [({ workerDb }, use) => withLogin(workerDb, 'DATABASE_URL_VIEWER', 'viewer-role.sql', use), { scope: 'worker', auto: true }],
});

export async function connectApp(db: Database, adminId: string, app: App = 'claude', scopes: Scope[] = ['wedding:read', 'wedding:write']) {
  const token = newToken();
  const clientId = `${app}-${newToken()}`;
  await db.insert(oauthClients).values({ id: clientId, registration: 'dcr', name: app, app });
  const [grant] = await db.insert(oauthGrants).values({ clientId, adminId, scopes, resource: `${LOCAL_SITE.origin}/mcp` }).returning();
  await db.insert(oauthTokens).values({ tokenHash: hashToken(token), grantId: grant.id, kind: 'access', expiresAt: new Date(Date.now() + 60_000) });
  return new FakeApp(token);
}

const META = 'io.modelcontextprotocol/';
export const MODERN = '2026-07-28';

export class FakeApp {
  readonly mail: EmailPayload[] = [];
  readonly rebuilt: string[] = [];
  cleared = 0;
  constructor(readonly token: string | null) {}

  /** Exactly what is given, for getting things wrong. */
  async raw(body: unknown, headers: Record<string, string> = {}, method = 'POST') {
    const response = await handleMcp(
      new Request(`${LOCAL_SITE.origin}/mcp`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(this.token && { Authorization: `Bearer ${this.token}` }), ...headers },
        ...(method === 'POST' && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
      {
        sendEmail: async (payload) => {
          this.mail.push(payload);
          return 'fake';
        },
        clearPages: async () => Boolean(++this.cleared),
        rebuildCalendars: async (ids) => void this.rebuilt.push(...ids),
      }
    );
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }

  request(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    const _meta = { [`${META}protocolVersion`]: MODERN, [`${META}clientCapabilities`]: {} };
    return this.raw(
      { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } },
      { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method, ...(typeof params.name === 'string' && { 'Mcp-Name': params.name }), ...headers }
    );
  }

  /** What the tool said, as the model reads it. */
  async tool(name: string, args: Record<string, unknown> = {}) {
    const { status, body } = await this.request('tools/call', { name, arguments: args });
    if (status !== 200 || !body.result) throw new Error(`${name}: ${status} ${JSON.stringify(body)}`);
    return { ...JSON.parse(body.result.content[0].text), isError: body.result.isError };
  }

  /** Previews, then applies with the code. */
  async twice(name: string, args: Record<string, unknown>) {
    const preview = await this.tool(name, args);
    if (!preview.code) throw new Error(`${name}: no code. ${JSON.stringify(preview)}`);
    return { preview, applied: await this.tool(name, { ...args, code: preview.code }) };
  }
}
