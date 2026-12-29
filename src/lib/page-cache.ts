/**
 * Netlify keeps a copy of most pages for an hour, and may show it once more after
 * that. They all carry this tag, so an edit that shows on them can clear them at once.
 * Used by `astro.config.mjs` and the homepage.
 */
export const PAGES_TAG = 'pages';

interface PageCache {
  enabled: boolean;
  invalidate(options: { tags: string[] }): Promise<void>;
}

/** Call after the change is saved. False when they will only catch up later. */
export async function clearPages(cache: PageCache | undefined): Promise<boolean> {
  if (!cache?.enabled) return true;
  try {
    await cache.invalidate({ tags: [PAGES_TAG] });
    return true;
  } catch (error) {
    console.error('Could not clear the cached pages:', error);
    return false;
  }
}
export const PAGES_LATE = 'Saved, but the website may show the old version for an hour or so.';
