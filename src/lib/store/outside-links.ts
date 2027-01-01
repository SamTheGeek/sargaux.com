/**
 * Claude and ChatGPT may reword the site's text, but not send guests somewhere new:
 * a guest's message could have tricked them, and their confirmation code proves
 * nothing about a person agreeing.
 */
import { withSaved, type SavedEntry, type SavedText } from '../../content/site-text';
import { sql } from 'drizzle-orm';
import type { Executor } from '../../db/client';
import { siteText } from '../../db/schema';
import { textBlocks } from '../text-markdown';
import { InvalidChangeError } from './errors';

/** Anything that reads as a web or email address, `example.com` included. */
const ADDRESS = /(?:https?|mailto):|[\p{L}\p{N}-]{1,63}\.\p{L}{2,}|\d{1,3}(?:\.\d{1,3}){3}/iu;
/** The whole of it, so nothing can follow our own name. */
const OURS = /^(?:https:\/\/)?(?:www\.)?sargaux\.com(?:\/[\w\-./#?=&%]*)?$/i;

/** As a person or a browser would read it: no invisible characters, no lookalike dots or letters. */
const readable = (text: string) =>
  text.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '').replace(/。/g, '.');

/** The words a guest sees, joined up as they are on the page whatever is bold or a link. */
const visible = (html: string) =>
  html.replace(/<br>|<\/(?:p|li)>/g, ' ').replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|quot);/g, ' ').replace(/&amp;/g, '&');

/**
 * Every address in the finished site, deadlines filled in. Links are found by the
 * page's own renderer, so what counts as one can't differ from what guests get.
 */
export function outsideAddresses(saved: SavedText): Set<string> {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (!('en' in node && typeof node.en === 'string' && 'fr' in node && typeof node.fr === 'string')) return Object.values(node).forEach(walk);
    for (const text of [node.en, node.fr]) {
      const html = textBlocks(text);
      for (const [, url] of html.matchAll(/<a href="([^"]*)"/g)) if (!url.startsWith('/')) found.add(url);
      for (const word of readable(`${text}\n${visible(html)}`).split(/[\s()[\]{}<>"“”«»]+/)) {
        if (!ADDRESS.test(word)) continue;
        const address = word.replace(/^[*_'’]+|[.,;:!?*_'’…]+$/g, '');
        if (!OURS.test(address)) found.add(address);
      }
    }
  };
  walk(withSaved(saved));
  return found;
}

export async function savedText(db: Executor): Promise<SavedText> {
  const rows = await db.select({ key: siteText.key, en: siteText.en, fr: siteText.fr, frenchStatus: siteText.frenchStatus }).from(siteText);
  return Object.fromEntries(rows.map(({ key, ...text }) => [key, text]));
}

/** Whether an edit changes what the automatic emails say, or in which language. Another text's can, such as a deadline an email mentions. */
export async function changesEmails(db: Executor, key: string, next: SavedEntry): Promise<boolean> {
  const saved = await savedText(db);
  return JSON.stringify(withSaved(saved).emails) !== JSON.stringify(withSaved({ ...saved, [key]: next }).emails);
}

/** Assistants' edits to the site's text wait for each other here, and for an approval of theirs. */
export const lockAssistantEdits = (db: Executor) => db.execute(sql`select pg_advisory_xact_lock(hashtext('site_text_links'))`);

/**
 * Refuses an edit that adds an address the site doesn't have. It looks at the whole
 * site, since a deadline is filled into other texts. Inside a transaction, assistants'
 * edits wait for each other here, so two can't each add half of one.
 */
export async function refuseNewAddress(db: Executor, key: string, next: SavedEntry): Promise<void> {
  await lockAssistantEdits(db);
  const saved = await savedText(db);
  const known = outsideAddresses(saved);
  if ([...outsideAddresses({ ...saved, [key]: next })].some((address) => !known.has(address))) {
    throw new InvalidChangeError('A new web or email address can only be added by Sam or Margaux, on /admin/text.');
  }
}
