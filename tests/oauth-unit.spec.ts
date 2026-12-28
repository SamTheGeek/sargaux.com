import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { isAdminAreaPath } from '../src/lib/admin/headers';
import { LIVE_SITE, previewSite, siteFor } from '../src/lib/admin/site';
import { clientFromDocument } from '../src/lib/oauth/clients';
import {
  appForClientDocument,
  appForRedirect,
  authorizationServerMetadata,
  isMcpResource,
  protectedResourceMetadata,
} from '../src/lib/oauth/config';
import { fetchPublicJson, isPublicAddress, publicLookup } from '../src/lib/oauth/safe-fetch';

test.describe('hostnames', () => {
  const at = (address: string) => siteFor(new URL(address))?.rpId ?? null;

  test('only the exact known origins have an admin area', () => {
    process.env.ADMIN_PREVIEW_HOST = 'admin--sargaux.netlify.app';
    expect(at('https://sargaux.com/admin')).toBe('sargaux.com');
    expect(at('http://localhost:1213/admin')).toBe('localhost');
    expect(at('https://admin--sargaux.netlify.app/admin')).toBe('admin--sargaux.netlify.app');
    for (const other of [
      'http://sargaux.com', 'https://www.sargaux.com', 'https://sargaux.com:8443', 'https://sargaux.com.evil.example',
      'http://localhost:4000', 'http://127.0.0.1:1213', 'https://deploy-preview-1--sargaux.netlify.app',
    ]) expect(at(other), other).toBeNull();
    delete process.env.ADMIN_PREVIEW_HOST;
    expect(at('https://admin--sargaux.netlify.app/admin')).toBeNull();
  });

  test('localhost is refused on Netlify, and a malformed preview host is ignored', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'ssr';
    expect(at('http://localhost:1213')).toBeNull();
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    for (const bad of ['https://x.netlify.app', 'x.netlify.app/', '*.netlify.app', 'netlify', 'x.netlify.app:443']) {
      expect(previewSite(bad), bad).toBeNull();
    }
  });
});

test('admin headers cover the admin area and nothing beside it', () => {
  for (const path of ['/admin', '/admin/', '/admin/security', '/api/admin/send-email', '/oauth/authorize']) {
    expect(isAdminAreaPath(path), path).toBe(true);
  }
  for (const path of ['/', '/administrator', '/api/administer', '/nyc/admin', '/oauthx']) {
    expect(isAdminAreaPath(path), path).toBe(false);
  }
});

test('no admin or OAuth page is in routeRules', () => {
  const config = readFileSync(join(import.meta.dirname, '../astro.config.mjs'), 'utf8');
  const rules = config.slice(config.indexOf('routeRules: {'), config.indexOf('security: {'));
  expect(rules).toContain("'/nyc'");
  expect(rules).not.toMatch(/^\s*['"][^'"]*(admin|oauth|\*|\[)/m);
});

test.describe('who may connect', () => {
  test('approvals go only to the exact Claude and ChatGPT addresses', () => {
    expect(appForRedirect('https://claude.ai/api/mcp/auth_callback')).toBe('claude');
    expect(appForRedirect('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('chatgpt');
    expect(appForRedirect('https://chatgpt.com/connector/oauth/abc_DEF-123')).toBe('chatgpt');
    for (const uri of [
      'https://claude.ai/api/mcp/auth_callback/', 'https://claude.ai/api/mcp/auth_callback?x=1',
      'http://claude.ai/api/mcp/auth_callback', 'https://claude.ai.evil.example/api/mcp/auth_callback',
      'https://claude.ai@evil.example/api/mcp/auth_callback', 'https://CLAUDE.ai/api/mcp/auth_callback',
      'https://chatgpt.com/connector/oauth/', 'https://chatgpt.com/connector/oauth/a/b',
      'https://chatgpt.com/connector/oauth/../x', 'https://chatgpt.com/connector/oauth/abc\n',
      'http://localhost:3118/callback', 'http://127.0.0.1/callback', '',
    ]) expect(appForRedirect(uri), uri).toBeNull();
  });

  test('client documents are fetched only from the exact known addresses', () => {
    expect(appForClientDocument('https://claude.ai/oauth/mcp-oauth-client-metadata')).toBe('claude');
    expect(appForClientDocument('https://chatgpt.com/oauth/client.json')).toBe('chatgpt');
    expect(appForClientDocument('https://chatgpt.com/oauth/abc-1/client.json')).toBe('chatgpt');
    for (const url of [
      'https://evil.example/client.json', 'http://chatgpt.com/oauth/client.json', 'https://chatgpt.com/oauth/../x/client.json',
      'https://chatgpt.com/oauth/client.json?x', 'https://claude.ai/oauth/claude-code-client-metadata', 'http://169.254.169.254/',
    ]) expect(appForClientDocument(url), url).toBeNull();
  });

  const url = 'https://chatgpt.com/oauth/client.json';
  // Shaped like the live document on 2026-12-28.
  const document = {
    client_id: url,
    client_name: 'ChatGPT',
    redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    jwks_uri: 'https://chatgpt.com/oauth/jwks.json',
  };

  test('a good client document is accepted, minus any address we do not know', () => {
    const extra = { ...document, redirect_uris: [...document.redirect_uris, 'https://evil.example/cb', 'https://claude.ai/api/mcp/auth_callback'] };
    expect(clientFromDocument(url, extra)).toEqual({
      id: url, registration: 'cimd', app: 'chatgpt', redirectUris: document.redirect_uris,
    });
  });

  for (const [why, change] of Object.entries({
    'another client_id': { client_id: 'https://chatgpt.com/oauth/x/client.json' },
    'a shared secret': { client_secret: 'x' },
    'a shared-secret method': { token_endpoint_auth_methods_supported: ['none', 'client_secret_post'] },
    'no public-client support': { token_endpoint_auth_methods_supported: ['private_key_jwt'] },
    'two sources of keys': { jwks: { keys: [] } },
    'no known return address': { redirect_uris: ['https://evil.example/cb'] },
    'no return addresses': { redirect_uris: undefined },
    'the wrong grant type': { grant_types: ['client_credentials'] },
    'the wrong response type': { response_types: ['token'] },
  })) {
    test(`a client document with ${why} is refused`, () => {
      expect(clientFromDocument(url, { ...document, ...change })).toBeNull();
    });
  }
});

test.describe('fetching client documents', () => {
  test('private and special addresses are not public', () => {
    for (const address of ['1.1.1.1', '104.18.32.47', '2606:4700::1111', '2a00:1450:4001::1']) {
      expect(isPublicAddress(address), address).toBe(true);
    }
    for (const address of [
      '127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
      '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', 'localhost', '',
    ]) expect(isPublicAddress(address), address).toBe(false);
  });

  test('a name that resolves to this machine is refused inside the lookup', async () => {
    for (const all of [true, false]) {
      const error = await new Promise<Error | null>((resolve) => publicLookup('localhost', { all }, resolve));
      expect(error?.message).toContain('public address');
    }
  });

  test('plain http, ports, credentials and literal addresses never connect', async () => {
    for (const address of [
      'http://chatgpt.com/x', 'https://chatgpt.com:8443/x', 'https://a:b@chatgpt.com/x', 'https://127.0.0.1/x',
      'https://[::1]/x', 'https://2130706433/x', 'file:///etc/passwd',
    ]) await expect(fetchPublicJson(address), address).rejects.toThrow('Not a public https address');
  });
});

test('the metadata says what both apps look for', () => {
  const server = authorizationServerMetadata(LIVE_SITE);
  const resource = protectedResourceMetadata(LIVE_SITE);
  expect(resource).toMatchObject({ resource: 'https://sargaux.com/mcp', authorization_servers: [server.issuer] });
  // offline_access belongs to the authorization server only, says the MCP spec.
  expect(resource.scopes_supported).not.toContain('offline_access');
  expect(server).toMatchObject({
    issuer: 'https://sargaux.com',
    client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  });
  expect(isMcpResource(LIVE_SITE, 'HTTPS://Sargaux.com/mcp')).toBe(true);
  for (const other of ['https://sargaux.com', 'https://sargaux.com/mcp/', 'https://sargaux.com/mcp#x', 'https://evil.example/mcp', '']) {
    expect(isMcpResource(LIVE_SITE, other), other).toBe(false);
  }
});
