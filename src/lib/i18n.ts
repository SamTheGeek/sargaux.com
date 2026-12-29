import type { Lang, PlainString, RichString } from '../content/strings';

/**
 * `t(entry)` is an entry's text in the guest's language. An entry that can hold
 * Markdown is refused, since its marks would show: use `<Text>` for those.
 */
export function createTranslator(lang: Lang = 'en') {
  const t = (str: PlainString): string => str[lang] ?? str.en;
  t.rich = (str: RichString): string => str[lang] ?? str.en;
  return t;
}
