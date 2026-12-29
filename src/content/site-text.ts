/**
 * The site's text with the edits made in /admin laid over what the code says.
 * The code decides which entries exist; an edit to one it no longer has is ignored.
 */
import { siteText, strings, type SiteStrings } from './strings';
import { fillShared } from './text-values';

/** Edited entries by key, such as `france.faq.items.wifi.a`. */
export type SavedText = Record<string, { en: string; fr: string }>;

const built = new WeakMap<SavedText, SiteStrings>();

export function withSaved(saved: SavedText): SiteStrings {
  if (Object.keys(saved).length === 0) return strings;
  let result = built.get(saved);
  if (!result) {
    const walk = (node: unknown, path: string): unknown => {
      if (!node || typeof node !== 'object') return node;
      if ('en' in node && typeof node.en === 'string') {
        const edit = Object.hasOwn(saved, path) ? saved[path] : undefined;
        return edit ? { ...node, en: edit.en, fr: edit.fr } : node;
      }
      const entries = Object.entries(node).map(([part, value]) => [part, walk(value, path ? `${path}.${part}` : part)] as const);
      return Array.isArray(node) ? entries.map(([, value]) => value) : Object.fromEntries(entries);
    };
    result = fillShared(walk(siteText, '') as typeof siteText);
    built.set(saved, result);
  }
  return result;
}
