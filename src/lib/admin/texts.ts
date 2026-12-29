/** The site's text for the Site text screens: the code's list of entries, saying what the database says. */
import { eq } from 'drizzle-orm';
import { TEXT_BY_KEY, TEXT_ENTRIES, type TextEntry } from '../../content/text-names';
import { placeholdersIn, SHARED_VALUES, TEXT_VALUES, type TextValue } from '../../content/text-values';
import { getDb } from '../../db/client';
import { siteText } from '../../db/schema';
import { DEFAULT_ASSUMPTIONS } from '../budget/assumptions';
import { formatEuros } from '../room-cost';
import { NEVER_EDITED, startingStatus } from '../store/site-text';
import { getRow } from './rows';
import type { Values } from './text-preview';

export interface SiteText extends TextEntry {
  frenchStatus: (typeof siteText.$inferSelect)['frenchStatus'];
  notes: string;
  updatedAt: Date;
}

const merge = (entry: TextEntry, row: typeof siteText.$inferSelect | undefined): SiteText =>
  row
    ? { ...entry, en: row.en, fr: row.fr, frenchStatus: row.frenchStatus, notes: row.notes, updatedAt: row.updatedAt }
    : { ...entry, frenchStatus: startingStatus(entry), notes: '', updatedAt: NEVER_EDITED };

export async function loadTexts(): Promise<SiteText[]> {
  const rows = new Map((await getDb().select().from(siteText)).map((row) => [row.key, row]));
  return TEXT_ENTRIES.map((entry) => merge(entry, rows.get(entry.key)));
}

/** Null for a key the site doesn't use. */
export async function loadText(key: string | undefined): Promise<SiteText | null> {
  const entry = TEXT_BY_KEY.get(key ?? '');
  if (!entry) return null;
  const [row] = await getDb().select().from(siteText).where(eq(siteText.key, entry.key));
  return merge(entry, row);
}

export interface PlaceholderInfo {
  name: string;
  meaning: string;
  en: string;
  fr: string;
  /** Differs from one place to the next, so the value is made up. */
  example: boolean;
  /** Where it is changed. */
  href?: string;
}

const EXAMPLES: Partial<Record<TextValue, string>> = { 'guest name': 'Odile Fournel', 'photo number': '12', 'photo count': '48' };

/** The placeholders this text can hold, with what guests see in their place now. */
export async function placeholdersFor(text: SiteText): Promise<PlaceholderInfo[]> {
  const original = TEXT_BY_KEY.get(text.key)!;
  const own = placeholdersIn(original.en + original.fr);
  const isDeadline = SHARED_VALUES.some(({ key }) => key === text.key);
  const names = new Set([...own, ...(isDeadline ? [] : SHARED_VALUES.map(({ name }) => name))]) as Set<TextValue>;
  const result: PlaceholderInfo[] = [];
  for (const name of names) {
    const info = { name, meaning: TEXT_VALUES[name], example: false };
    const shared = SHARED_VALUES.find((value) => value.name === name);
    if (shared) {
      const { en, fr } = (await loadText(shared.key))!;
      result.push({ ...info, en, fr, href: `/admin/text/${shared.key}` });
    } else if (name === 'room price' || name === 'person price') {
      const price = Number((await getRow('budgetAssumptions', 'nightlyRepayment'))?.value ?? DEFAULT_ASSUMPTIONS.nightlyRepayment) * (name === 'room price' ? 2 : 1);
      result.push({ ...info, en: formatEuros(price, 'en'), fr: formatEuros(price, 'fr'), href: '/admin/housing' });
    } else if (name === 'gallery name') {
      const { en, fr } = (await loadText('nyc.photos.galleries.celebration'))!;
      result.push({ ...info, en, fr, example: true });
    } else {
      const example = EXAMPLES[name]!;
      result.push({ ...info, en: example, fr: example, example: true });
    }
  }
  return result;
}

export const valuesIn = (lang: 'en' | 'fr', placeholders: PlaceholderInfo[]): Values =>
  Object.fromEntries(placeholders.map((one) => [one.name, one[lang]]));

/** Words that say when something is. Calendars and the RSVP form don't read them. */
export const isTimeOrDate = (key: string): boolean => /\.(time|timeEnd|sunsetTime|date|heroDate|deadlineDate)$/i.test(key);

export const frenchToDo = (text: SiteText): boolean => !text.englishOnly && text.frenchStatus !== 'ready';

export const FRENCH_TAG = { ready: '', check: 'French to check', needed: 'French needed' } as const;
