/**
 * Editing the site's text: what is stored, what is refused, and what the site
 * then says. Names, placeholders and the preview belong to `site-text-unit`.
 */
import { eq } from 'drizzle-orm';
import { TEXT_BY_KEY } from '../src/content/text-names';
import { budgetAssumptions, siteText } from '../src/db/schema';
import { loadText } from '../src/lib/admin/texts';
import { StaleChangeError } from '../src/lib/store/errors';
import * as store from '../src/lib/store/postgres';
import { guestActions } from '../src/lib/store/actions';
import { recordStore } from '../src/lib/store/records';
import { NEVER_EDITED } from '../src/lib/store/site-text';
import { expect, test } from './helpers-db';

const admin = { channel: 'admin' } as const;
const WIFI = 'france.faq.items.wifi.a';
const save = (key: string, values: Record<string, unknown>, openedAt?: Date) => recordStore.update('siteText', key, values, admin, openedAt);

test('the first edit keeps what the code said, so it can be undone', async ({ db }) => {
  const original = TEXT_BY_KEY.get(WIFI)!;
  expect(await db.select().from(siteText)).toHaveLength(0);

  const saved = await save(WIFI, { en: 'Yes, everywhere.', fr: 'Oui, partout.', frenchStatus: 'ready' }, NEVER_EDITED);
  expect(saved.pagesStale).toBe(true);
  expect(await loadText(WIFI)).toMatchObject({ en: 'Yes, everywhere.', fr: 'Oui, partout.', frenchStatus: 'ready' });
  expect(await store.getSavedText()).toEqual({ [WIFI]: { en: 'Yes, everywhere.', fr: 'Oui, partout.', frenchStatus: 'ready' } });

  // Someone else opened the page before that edit.
  await expect(save(WIFI, { en: 'No.' }, NEVER_EDITED)).rejects.toThrow(StaleChangeError);

  const undone = await guestActions.undo(saved.batchId, admin);
  expect(undone.pagesStale).toBe(true);
  expect(await loadText(WIFI)).toMatchObject({ en: original.en, fr: original.fr });
});

test('French nobody has confirmed is never marked ready', async () => {
  const status = async () => (await loadText(WIFI))!.frenchStatus;
  await save(WIFI, { frenchStatus: 'ready' });
  await save(WIFI, { en: 'Yes, everywhere.' });
  expect(await status()).toBe('check');
  await save(WIFI, { frenchStatus: 'ready' });
  await save(WIFI, { fr: 'Oui, partout.' });
  expect(await status()).toBe('check');
  await save(WIFI, { frenchStatus: 'needed' });
  expect((await loadText(WIFI))!.fr).toBe('Yes, everywhere.');
  await save(WIFI, { en: 'Yes.' });
  expect(await loadText(WIFI)).toMatchObject({ fr: 'Yes.', frenchStatus: 'needed' });
});

test('text that would break a page is refused, and leaves nothing behind', async ({ db }) => {
  const rich = [...TEXT_BY_KEY.values()].find((entry) => entry.rich && !entry.en.includes('{') && !entry.englishOnly)!;
  const plain = [...TEXT_BY_KEY.values()].find((entry) => !entry.rich && !entry.en.includes('{') && !entry.englishOnly)!;
  const priced = [...TEXT_BY_KEY.values()].find((entry) => entry.en.includes('{room price}'))!;
  const englishOnly = [...TEXT_BY_KEY.values()].find((entry) => entry.englishOnly)!;
  const refused: [string, Record<string, unknown>, RegExp][] = [
    ['france.nothing', { en: 'x' }, /doesn't exist/],
    ['__proto__', { en: 'x' }, /doesn't exist/],
    [rich.key, { en: ' ' }, /can't be empty/],
    [rich.key, { en: 'At {time}' }, /\{time\}/],
    [rich.key, { fr: 'x'.repeat(10_001), frenchStatus: 'ready' }, /at most/],
    [plain.key, { en: 'One\ntwo' }, /single line/],
    [priced.key, { en: 'It is cheap' }, /must still contain \{room price\}/],
    [priced.key, { fr: 'Pas cher', frenchStatus: 'ready' }, /must still contain \{room price\}/],
    ['france.rsvp.deadlineDate', { en: '{France RSVP deadline}' }, /can be filled in/],
    [englishOnly.key, { fr: 'Bonjour' }, /English only/],
  ];
  for (const [key, values, problem] of refused) await expect(save(key, values), `${key} ${JSON.stringify(values).slice(0, 60)}`).rejects.toThrow(problem);
  expect(await db.select().from(siteText)).toHaveLength(0);
  await save(rich.key, { en: 'Reply by {France RSVP deadline}' });
});

test('an English-only text stays the same in both languages', async ({ db }) => {
  const { key } = [...TEXT_BY_KEY.values()].find((entry) => entry.englishOnly && !entry.en.includes('{'))!;
  await save(key, { en: 'New words' });
  expect((await db.select().from(siteText).where(eq(siteText.key, key)))[0]).toMatchObject({ en: 'New words', fr: 'New words' });
});

test('the room price clears the cached pages too, and other assumptions don’t', async ({ db }) => {
  await db.insert(budgetAssumptions).values(['nightlyRepayment', 'turnout'].map((key) => ({ key, label: key, value: 1 })));
  const price = await recordStore.update('budgetAssumptions', 'nightlyRepayment', { value: 80 }, admin);
  expect(price.pagesStale).toBe(true);
  expect((await guestActions.undo(price.batchId, admin)).pagesStale).toBe(true);
  expect((await recordStore.update('budgetAssumptions', 'turnout', { value: 0.8 }, admin)).pagesStale).toBe(false);
});
