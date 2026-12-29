/**
 * The website's own text, for Sam and Margaux only. What may be saved is decided
 * in `src/lib/store/site-text.ts`, as on /admin/text.
 */
import { z } from 'astro/zod';
import { withSaved, type SavedText } from '../../content/site-text';
import { TEXT_ENTRIES } from '../../content/text-names';
import { placeholdersIn } from '../../content/text-values';
import { frenchToDo, isTimeOrDate, loadText, loadTexts, placeholdersFor, type SiteText } from '../admin/texts';
import { textTitle } from '../admin/tables';
import { normalize } from '../normalize';
import { textBlocks, textPlain } from '../text-markdown';
import { hash } from '../store/changes';
import { InvalidChangeError, StaleChangeError } from '../store/errors';
import { recordStore } from '../store/records';
import { settleText } from '../store/site-text';
import { page, paged, search } from './inputs';
import { changeTool, readTool } from './tool';
import { twoStep } from './two-step';

const PAGES = [...new Set(TEXT_ENTRIES.map((entry) => entry.page))];
const TIME_NOTE = 'These are only the words on the page. The RSVP form and calendars use the event itself, which may need the same change.';

/** Web and email addresses as a guest would read them. */
const ADDRESS = /(?:https?:|mailto:|www\.)[^\s)]*|[^\s()@]+@[^\s()@]+\.[^\s()@]+/gi;

/**
 * Every place outside this site that the site's text leads to or spells out. It reads
 * the finished text through the page's own renderer, with deadlines filled in and
 * invisible characters gone, so nothing can look different here than it does to guests.
 */
function outsideAddresses(saved: SavedText): Set<string> {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (!('en' in node && typeof node.en === 'string' && 'fr' in node && typeof node.fr === 'string')) return Object.values(node).forEach(walk);
    for (const text of [node.en, node.fr]) {
      for (const [, url] of textBlocks(text).matchAll(/<a href="([^"]*)"/g)) if (!url.startsWith('/')) found.add(url);
      for (const [address] of `${text}\n${textPlain(text)}`.replace(/\p{Cf}/gu, '').matchAll(ADDRESS)) {
        if (!/^https:\/\/sargaux\.com(\/|$)/.test(address)) found.add(address);
      }
    }
  };
  walk(withSaved(saved));
  return found;
}

const shown = (text: SiteText) => ({
  key: text.key,
  name: text.name,
  page: text.page,
  english: text.en,
  ...(text.englishOnly ? { englishOnly: true } : { french: text.frenchStatus === 'needed' ? null : text.fr, frenchStatus: text.frenchStatus }),
  format: text.rich ? 'markdown' : 'plain, one line',
  ...(isTimeOrDate(text.key) && { note: TIME_NOTE }),
});

/** What the placeholders in these texts say to guests now. */
async function valuesOf(texts: SiteText[]) {
  const wanted = new Set(texts.flatMap((text) => placeholdersIn(text.en + text.fr)));
  const values: Record<string, unknown> = {};
  for (const text of texts) {
    if (!placeholdersIn(text.en + text.fr).some((name) => !(name in values))) continue;
    for (const { name, meaning, en, fr, example } of await placeholdersFor(text)) {
      if (wanted.has(name)) values[name] = { meaning, [example ? 'example' : 'now']: en === fr ? en : { english: en, french: fr } };
    }
  }
  return values;
}

export const findSiteText = readTool({
  name: 'find_site_text',
  title: 'Find website text',
  description:
    'Use this when you need the words on the wedding website, in English and French, or the key edit_site_text needs. Searches names, pages and both languages. frenchToDo lists texts whose French is missing ("needed": guests see the English) or not approved yet ("check"). Names, times and places of events are not here: use list_records with events. Words in {braces} are filled in by the site, and placeholders says with what.',
  input: z.strictObject({
    search: search.optional().describe('Words that all appear in its name, page or text'),
    page: z.enum(PAGES).optional(),
    frenchToDo: z.boolean().default(false),
    ...page,
  }),
  async run(input) {
    const words = normalize(input.search ?? '').split(' ').filter(Boolean);
    const found = (await loadTexts()).filter((text) => {
      if (input.page && text.page !== input.page) return false;
      if (input.frenchToDo && !frenchToDo(text)) return false;
      const all = normalize([text.name, text.page, text.key, text.en, text.fr].join(' '));
      return words.every((word) => all.includes(word));
    });
    const result = paged(found, input);
    return { data: { ...result, rows: result.rows.map(shown), placeholders: await valuesOf(result.rows) } };
  },
});

export const editSiteText = changeTool({
  name: 'edit_site_text',
  title: 'Edit website text',
  description: `Use this to change one text on the wedding website. Every guest sees it as soon as it is saved. Takes two calls: the first returns the text before and after with a code and changes nothing. Show both to the person, then repeat the same input with the code once they agree.
Give only the languages that change. Never change French nobody asked about.
When the English changes, always bring up the French. If it is simple (a label, a button, or one short factual sentence), offer a translation, show it, and use it only if they agree. Match the site: "vous", and the words nearby texts use. For anything else (several sentences, humor, feeling, idiom, or instructions guests must follow), ask them for the French, and don't draft it unless they ask. If they don't have it yet, save only the English; the French stays and is marked to check.
frenchFrom says who wrote the French: "person" only if they gave you those exact words, otherwise "assistant", even if they agreed to it. Yours is marked to check.
Keep every {placeholder}. Text whose format is markdown can hold **bold**, *italic*, [links](/france/travel) and "- " lists. A new link to another website, or to an email address, can only be added on /admin/text. This text is public: never put a guest's name, an address or a door code in it.`,
  input: z.strictObject({
    key: z.string().min(1).max(200).describe('From find_site_text'),
    english: z.string().max(10_000).optional(),
    french: z.string().max(10_000).optional(),
    frenchFrom: z.enum(['person', 'assistant']).optional().describe('Needed with french'),
    frenchStillRight: z.literal(true).optional().describe('Only when the English changes and the person says the French still matches it'),
    code: z.string().max(100).optional().describe('From the preview. Leave out to get a preview first'),
  }),
  async run(input, context) {
    const { key, english, french, frenchFrom, frenchStillRight } = input;
    if (english === undefined && french === undefined) throw new InvalidChangeError('Give the new English, the new French, or both.');
    if ((french === undefined) !== (frenchFrom === undefined)) throw new InvalidChangeError('Give french and frenchFrom together.');
    if (frenchStillRight && (english === undefined || french !== undefined)) {
      throw new InvalidChangeError('frenchStillRight is only for changing the English alone.');
    }
    const text = await loadText(key);
    if (!text) throw new InvalidChangeError("That text doesn't exist. find_site_text gives the keys.");
    if (frenchStillRight && text.frenchStatus !== 'ready') throw new InvalidChangeError('The French of this text isn’t approved yet, so it can’t still be right.');

    // The code goes to the assistant, so nothing proves a person agreed. A guest's message that
    // tricks it must not be able to send other guests to someone else's website.
    // Checked over the whole site, since a deadline is filled into other texts.
    const saved: SavedText = Object.fromEntries((await loadTexts()).map((one) => [one.key, { en: one.en, fr: one.fr }]));
    const known = outsideAddresses(saved);
    const next = outsideAddresses({ ...saved, [key]: { en: english ?? text.en, fr: french ?? text.fr } });
    if ([...next].some((address) => !known.has(address))) {
      throw new InvalidChangeError('A new link to another website or an email address can only be added by Sam or Margaux, on /admin/text.');
    }

    const status = frenchStillRight || frenchFrom === 'person' ? 'ready' : frenchFrom === 'assistant' ? 'check' : undefined;
    const values = {
      ...(english !== undefined && { en: english }),
      ...(french !== undefined && { fr: french }),
      ...(status && { frenchStatus: status }),
    };
    const now = { key, en: text.en, fr: text.fr, frenchStatus: text.frenchStatus };
    const fingerprint = hash([now, text.updatedAt.toISOString()]);
    return twoStep(context, 'edit_site_text', input, {
      async preview() {
        const next = { ...now, ...settleText(now, values) };
        const same = (['en', 'fr', 'frenchStatus'] as const).every((column) => next[column] === now[column]);
        const after = shown({ ...text, ...next } as SiteText);
        return {
          summary: `Change “${textTitle(key)}” on the website.`,
          rows: same ? [] : [{ table: 'site_text', key, label: textTitle(key), before: shown(text), after }],
          warnings: [
            ...(isTimeOrDate(key) ? [TIME_NOTE] : []),
            ...(!text.englishOnly && next.frenchStatus === 'check' ? ['The French will be marked to check, for Sam or Margaux to approve on /admin/text.'] : []),
          ],
          fingerprint,
        };
      },
      async apply(expected) {
        if (expected !== fingerprint) throw new StaleChangeError();
        // The date makes the store refuse an edit made since the lines above.
        return recordStore.update('siteText', key, values, context.caller.actor, text.updatedAt);
      },
    });
  },
});
