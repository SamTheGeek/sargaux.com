/**
 * The few Notion calls the copy-back needs, behind an interface so tests can
 * pass a fake. Uses the 2022-06-28 API, like `queryDatabase` in src/lib/notion.ts.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NotionProperties = Record<string, any>;

export interface NotionPage {
  id: string;
  properties: NotionProperties;
  archived?: boolean;
  in_trash?: boolean;
}

export interface NotionApi {
  /** Every live row of a database. */
  queryAll(databaseId: string): Promise<NotionPage[]>;
  /** The database's property definitions. */
  describe(databaseId: string): Promise<NotionProperties>;
  createPage(databaseId: string, properties: NotionProperties): Promise<NotionPage>;
  updatePage(pageId: string, change: { properties?: NotionProperties; archived?: boolean }): Promise<void>;
}

// Notion allows about 3 requests a second per key, and the live site shares it.
const REQUEST_GAP_MS = 400;
const MAX_TRIES = 8;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function notionApi(
  key: string,
  { fetch: send = fetch, sleep = pause }: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}
): NotionApi {
  let nextSlot = 0;

  /**
   * `repeatable` is false for creating a page: after a dropped connection or a
   * server error the page may exist, and trying again could make a second one.
   * A 429 was never processed, so that is always safe to retry.
   */
  async function call(method: string, path: string, body?: unknown, repeatable = true) {
    let reason = '';
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      const slot = Math.max(Date.now(), nextSlot);
      nextSlot = slot + REQUEST_GAP_MS;
      await sleep(slot - Date.now());

      let response: Response | undefined;
      try {
        response = await send(`https://api.notion.com/v1/${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'Notion-Version': '2022-06-28',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        reason = 'no connection';
      }
      if (response?.ok) return response.json();
      if (response) {
        const { status } = response;
        const error = (await response.json().catch(() => null)) as { message?: string } | null;
        reason = `${status} ${error?.message ?? ''}`.trim();
        if (status !== 429 && status !== 409 && status < 500) throw new Error(`Notion refused ${method} ${path}: ${reason}`);
      }
      if (!repeatable && response?.status !== 429) {
        throw new Error(`Creating a page failed (${reason}). It may exist anyway: run the script again and it will look for it.`);
      }
      await sleep(1000 * (Number(response?.headers.get('retry-after')) || attempt));
    }
    throw new Error(`Notion still failing after ${MAX_TRIES} tries: ${reason}`);
  }

  return {
    async queryAll(databaseId) {
      const pages: NotionPage[] = [];
      let cursor: string | undefined;
      do {
        const result = await call('POST', `databases/${databaseId}/query`, { page_size: 100, start_cursor: cursor });
        pages.push(...result.results);
        cursor = result.has_more ? result.next_cursor : undefined;
      } while (cursor);
      return pages.filter((page) => !page.archived && !page.in_trash);
    },
    describe: async (databaseId) => (await call('GET', `databases/${databaseId}`)).properties,
    createPage: (databaseId, properties) =>
      call('POST', 'pages', { parent: { database_id: databaseId }, properties }, false),
    updatePage: async (pageId, change) => {
      await call('PATCH', `pages/${pageId}`, change);
    },
  };
}
