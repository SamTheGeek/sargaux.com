/**
 * Renders `.astro` pages without a server, a port or a browser, against the test
 * database. Middleware doesn't run, which is the point for `/admin`: its pages
 * must refuse strangers by themselves.
 */
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { getViteConfig } from 'astro/config';
import { createServer, type ViteDevServer } from 'vite';
import { LOCAL_SITE } from '../src/lib/admin/site';
import type { FakeBrowser } from './helpers-webauthn';

export interface PageRenderer {
  /** `file` is under `src/pages/`; `params` fills in its `[brackets]`. */
  open(file: string, browser: FakeBrowser, path: string, params?: Record<string, string>): Promise<Response>;
  close(): Promise<void>;
}

export async function startRenderer(): Promise<PageRenderer> {
  const config = await getViteConfig({ server: { middlewareMode: true }, logLevel: 'error' })({ mode: 'test', command: 'serve' });
  const vite: ViteDevServer = await createServer({ ...config, configFile: false });
  const container = await AstroContainer.create();
  return {
    async open(file, browser, path, params = {}) {
      const page = await vite.ssrLoadModule(`/src/pages/${file}`);
      const cookie = [...browser.jar].map(([name, value]) => `${name}=${value}`).join('; ');
      return container.renderToResponse(page.default, {
        request: new Request(new URL(path, LOCAL_SITE.origin), { headers: { Cookie: cookie } }),
        params,
        routeType: 'page',
        partial: false,
      });
    },
    async close() {
      // Vite loaded its own copy of the database client, with its own connections.
      await (await vite.ssrLoadModule('/src/db/client.ts')).closeDb();
      await vite.close();
    },
  };
}
