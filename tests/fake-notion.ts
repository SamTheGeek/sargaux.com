/** An in-memory Notion for the copy-back tests. Never talks to the real one. */
import { randomUUID } from 'node:crypto';
import type { NotionApi, NotionPage, NotionProperties } from '../scripts/lib/notion-api';

export const DATABASES = { guests: 'db-guests', events: 'db-events', responses: 'db-responses' };

export class FakeNotion implements NotionApi {
  pages = new Map<string, NotionPage & { database: string }>();
  writes = 0;
  /** Throws once this many writes have been made. */
  failAfter = Infinity;

  add(database: string, properties: NotionProperties, id: string = randomUUID()) {
    this.pages.set(id, { id, database, properties: structuredClone(properties) });
    return id;
  }
  private countWrite() {
    if (this.writes >= this.failAfter) throw new Error('Connection lost');
    this.writes++;
  }
  async queryAll(database: string) {
    return structuredClone([...this.pages.values()].filter((page) => page.database === database && !page.archived));
  }
  async describe() {
    return { Day: { relation: { database_id: 'db-days' } } };
  }
  async createPage(database: string, properties: NotionProperties) {
    this.countWrite();
    return this.pages.get(this.add(database, properties))!;
  }
  async updatePage(id: string, change: { properties?: NotionProperties; archived?: boolean }) {
    this.countWrite();
    const page = this.pages.get(id);
    if (!page || page.archived) throw new Error(`No page ${id}`);
    Object.assign(page.properties, structuredClone(change.properties ?? {}));
    if (change.archived) page.archived = true;
  }
  /** In the shape the real API returns, for the site's own parsers. */
  siteView(database: string) {
    const parts = (items: { text: { content: string } }[]) => items.map((item) => ({ ...item, plain_text: item.text.content }));
    return [...this.pages.values()]
      .filter((page) => page.database === database && !page.archived)
      .map((page) => ({
        object: 'page',
        id: page.id,
        properties: Object.fromEntries(
          Object.entries(page.properties).map(([name, value]) => [
            name,
            value.title ? { title: parts(value.title) } : value.rich_text ? { rich_text: parts(value.rich_text) } : value,
          ])
        ),
      }));
  }
}
