/** The rules for editing the site's text. `records.ts` saves it like any other row. */
import type { Tx } from '../../db/client';
import { siteText } from '../../db/schema';
import { TEXT_BY_KEY, type TextEntry } from '../../content/text-names';
import { placeholdersIn, SHARED_VALUES } from '../../content/text-values';
import { isStorableText } from '../text';
import type { Row } from './changes';
import { InvalidChangeError } from './errors';

const MAX_LENGTH = { short: 1000, long: 10_000 };

function entryFor(key: string): TextEntry {
  const entry = TEXT_BY_KEY.get(key);
  if (!entry) throw new InvalidChangeError("That text doesn't exist.");
  return entry;
}

export const startingStatus = (entry: TextEntry) => entry.french ?? 'ready';

/**
 * Adds the row an entry gets the first time someone edits it, saying what the
 * code says. That isn't a change, so it isn't in the history, and the edit that
 * follows has a before to go back to. Dated 1970, which is also what the form
 * sends for an entry with no row, so a second person's edit is still noticed.
 */
export async function addText(tx: Tx, key: string): Promise<void> {
  const entry = entryFor(key);
  await tx
    .insert(siteText)
    .values({ key, en: entry.en, fr: entry.fr, frenchStatus: startingStatus(entry), updatedAt: NEVER_EDITED })
    .onConflictDoNothing();
}
export const NEVER_EDITED = new Date(0);

function check(text: string, language: 'English' | 'French', entry: TextEntry): void {
  const say = (problem: string) => new InvalidChangeError(`The ${language} ${problem}`);
  const max = entry.rich ? MAX_LENGTH.long : MAX_LENGTH.short;
  // What the code says in this language: one sentence has its deadline in French only, and another has no French at all.
  const original = language === 'English' ? entry.en : entry.fr;
  if (!text.trim() && original.trim()) throw say("can't be empty.");
  if (text.length > max || !isStorableText(text)) throw say(`must be plain text of at most ${max} characters.`);
  if (!entry.rich && text.includes('\n')) throw say('must be a single line here.');
  const used = placeholdersIn(text);
  const needed = placeholdersIn(original);
  const missing = needed.find((name) => !used.includes(name));
  if (missing) throw say(`must still contain {${missing}}, which is replaced by its value.`);
  // A deadline's own entry can't be made of deadlines.
  const own = [...placeholdersIn(entry.en), ...placeholdersIn(entry.fr)];
  const allowed = SHARED_VALUES.some(({ key }) => key === entry.key) ? [] : SHARED_VALUES.map(({ name }) => name as string);
  const unknown = used.find((name) => !own.includes(name) && !allowed.includes(name));
  if (unknown !== undefined) throw say(`contains {${unknown}}, which isn't something that can be filled in here.`);
}

/** The whole change that follows from what someone asked for. */
export function settleText(current: Row, values: Row): Row {
  const entry = entryFor(current.key as string);
  const patch = { ...values };
  if (entry.englishOnly && ('fr' in patch || 'frenchStatus' in patch)) throw new InvalidChangeError('This text is in English only.');
  const englishChanged = 'en' in patch && patch.en !== current.en;
  const frenchChanged = 'fr' in patch && patch.fr !== current.fr;
  if (!entry.englishOnly && !('frenchStatus' in patch) && (frenchChanged || (englishChanged && current.frenchStatus === 'ready'))) {
    // Only someone who says so makes it ready.
    patch.frenchStatus = 'check';
  }
  const next = { ...current, ...patch };
  if (entry.englishOnly || next.frenchStatus === 'needed') patch.fr = next.fr = next.en;
  if (englishChanged) check(next.en as string, 'English', entry);
  if (patch.fr !== undefined && patch.fr !== current.fr && next.fr !== next.en) check(next.fr as string, 'French', entry);
  return patch;
}
