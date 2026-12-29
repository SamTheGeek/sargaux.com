/**
 * The fixed facts of the OAuth server: who may connect, what they may ask for,
 * and the two public documents that describe it.
 *
 * Checked 2026-12-28 against claude.com/docs/connectors/building/authentication,
 * developers.openai.com/plugins/build/auth, the MCP authorization spec, and the
 * two apps' live client documents.
 */
import type { Site } from '../admin/site';

export type App = 'claude' | 'chatgpt';
export const APP_NAMES: Record<App, string> = { claude: 'Claude', chatgpt: 'ChatGPT' };

export const SCOPES = {
  'wedding:read': 'See guests, RSVPs, the budget, plans and notes',
  'wedding:write': 'Change them, under your name. Every change is recorded',
  'guests:read': 'See guests, their contact details and RSVPs, and what rooms in France cost and who has paid',
} as const;
export type Scope = keyof typeof SCOPES;
/** What an admin may give an app, and what apps are told to ask for. */
export const ALL_SCOPES: Scope[] = ['wedding:read', 'wedding:write'];
/** All a viewer can ever give, whatever the app asks for. Not advertised: an app can't know who is about to sign in. */
export const VIEWER_SCOPES: Scope[] = ['guests:read'];

export const CODE_SECONDS = 60;
export const ACCESS_SECONDS = 30 * 60;
export const REFRESH_SECONDS = 30 * 86_400;

/**
 * Where an approval may be sent. Claude Code's `http://localhost:{port}/callback`
 * is left out on purpose: any program on the computer could be listening there.
 */
export function appForRedirect(uri: string): App | null {
  if (uri === 'https://claude.ai/api/mcp/auth_callback') return 'claude';
  if (uri === 'https://chatgpt.com/connector_platform_oauth_redirect') return 'chatgpt';
  if (/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(uri)) return 'chatgpt';
  return null;
}

/** The client documents we will fetch. Nothing else is ever requested, whatever a caller asks for. */
export function appForClientDocument(url: string): App | null {
  if (url === 'https://claude.ai/oauth/mcp-oauth-client-metadata') return 'claude';
  if (url === 'https://chatgpt.com/oauth/client.json') return 'chatgpt';
  if (/^https:\/\/chatgpt\.com\/oauth\/[A-Za-z0-9_-]{1,128}\/client\.json$/.test(url)) return 'chatgpt';
  return null;
}

export const mcpResource = (site: Site): string => `${site.origin}/mcp`;

/** Whether a `resource` parameter means our MCP server. Only the case of the scheme and host may differ. */
export function isMcpResource(site: Site, value: string): boolean {
  return URL.canParse(value) && new URL(value).href === mcpResource(site);
}

const resourceMetadataUrl = (site: Site): string => `${site.origin}/.well-known/oauth-protected-resource/mcp`;

/** RFC 9728. */
export const protectedResourceMetadata = (site: Site) => ({
  resource: mcpResource(site),
  authorization_servers: [site.origin],
  scopes_supported: ALL_SCOPES,
  bearer_methods_supported: ['header'],
  resource_name: 'Chez Sargaux',
});

/** RFC 8414. `none` must be listed: both apps then connect as public clients with PKCE. */
export const authorizationServerMetadata = (site: Site) => ({
  issuer: site.origin,
  authorization_endpoint: `${site.origin}/oauth/authorize`,
  token_endpoint: `${site.origin}/oauth/token`,
  registration_endpoint: `${site.origin}/oauth/register`,
  revocation_endpoint: `${site.origin}/oauth/revoke`,
  scopes_supported: [...ALL_SCOPES, 'offline_access'],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
});

/** The `WWW-Authenticate` value that starts, or widens, a connection. */
export function bearerChallenge(site: Site, error?: 'invalid_token' | 'insufficient_scope', scopes = ALL_SCOPES) {
  const parts = [`resource_metadata="${resourceMetadataUrl(site)}"`, `scope="${scopes.join(' ')}"`];
  if (error) parts.unshift(`error="${error}"`);
  return `Bearer ${parts.join(', ')}`;
}
