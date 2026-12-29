/**
 * A pretend Notion, in memory, so the real `src/lib/notion.ts` can run next to
 * the Postgres store. It replaces `fetch` completely: no request can leave this
 * machine, and anything it doesn't know fails the test.
 */
import { randomUUID } from 'node:crypto';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Page = { object: 'page'; id: string; database: string; archived: boolean; properties: Record<string, any> };

const DATABASES = {
  NOTION_API_KEY: 'pretend',
  NOTION_GUEST_LIST_DB: 'guest-list',
  NOTION_EVENT_CATALOG_DB: 'event-catalog',
  NOTION_RSVP_RESPONSES_DB: 'rsvp-responses',
};

export const richText = (value: string | null | undefined) => ({
  rich_text: value ? [{ text: { content: value } }] : [],
});

const plain = (prop: any): string => (prop?.title ?? prop?.rich_text ?? []).map((item: any) => item.plain_text).join('');

function matches(page: Page, filter: any): boolean {
  if (!filter) return true;
  if (filter.and) return filter.and.every((part: any) => matches(page, part));
  if (filter.or) return filter.or.some((part: any) => matches(page, part));
  const prop = page.properties[filter.property];
  if (filter.relation) return (prop?.relation ?? []).some((item: any) => item.id === filter.relation.contains);
  if (filter.select) return prop?.select?.name === filter.select.equals;
  const contains = (filter.title ?? filter.rich_text)?.contains;
  if (contains !== undefined) return plain(prop).toLowerCase().includes(contains.toLowerCase());
  throw new Error(`Pretend Notion doesn't know this filter: ${JSON.stringify(filter)}`);
}

// Shared, because Notion's client keeps the first `fetch` it was given.
const pages = new Map<string, Page>();

export function pretendNotion() {
  pages.clear();
  const before = { fetch: globalThis.fetch, env: { ...process.env } };

  const write = (page: Page, properties: Record<string, any>) => {
    for (const [name, prop] of Object.entries(properties)) {
      const copy = structuredClone(prop);
      for (const item of copy.title ?? copy.rich_text ?? []) item.plain_text = item.text.content;
      page.properties[name] = copy;
    }
    if (page.database === 'guest-list') {
      const name = [page.properties['First Name'], page.properties['Last Name']].map(plain).filter(Boolean).join(' ');
      page.properties['Full Name'] = { formula: { string: name } };
    }
    return page;
  };
  const add = (database: string, properties: Record<string, any>, id: string = randomUUID()) => {
    const page: Page = { object: 'page', id, database, archived: false, properties: {} };
    pages.set(id, page);
    return write(page, properties);
  };

  Object.assign(process.env, DATABASES);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method?.toUpperCase() ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const [, , kind, id, action] = url.pathname.split('/');
    if (url.hostname !== 'api.notion.com') throw new Error(`Unexpected request to ${url.hostname}`);

    if (kind === 'databases' && action === 'query') {
      const results = [...pages.values()].filter((page) => page.database === id && matches(page, body.filter));
      return Response.json({ results, has_more: false });
    }
    if (kind === 'pages' && method === 'POST') return Response.json(add(body.parent.database_id, body.properties));
    const page = pages.get(id);
    if (kind === 'pages' && page && method === 'GET') return Response.json(page);
    if (kind === 'pages' && page && method === 'PATCH') return Response.json(write(page, body.properties ?? {}));
    throw new Error(`Pretend Notion doesn't know ${method} ${url.pathname}`);
  };

  return {
    add,
    page: (id: string) => pages.get(id)!,
    text: (id: string, property: string) => plain(pages.get(id)!.properties[property]),
    restore() {
      globalThis.fetch = before.fetch;
      for (const name of Object.keys(DATABASES)) {
        if (before.env[name] === undefined) delete process.env[name];
        else process.env[name] = before.env[name];
      }
    },
  };
}
