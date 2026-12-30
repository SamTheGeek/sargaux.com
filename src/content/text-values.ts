import type { LocalizedString } from './strings';

/**
 * The placeholders our text can use, written `{like this}`. A name is what
 * someone editing the text sees, so it has to explain itself.
 */
export const TEXT_VALUES = {
  'New York RSVP deadline': 'The last day to reply for New York',
  'France RSVP deadline': 'The last day to reply for France',
  'room price': 'One night in a room for two in France',
  'person price': 'One night in France for each person',
  'guest name': 'The name of the person who gets the email',
  'gallery name': 'The name of the photo gallery',
  'photo number': "The photo's place in the gallery",
  'photo count': 'How many photos the gallery has',
} as const;

export type TextValue = keyof typeof TEXT_VALUES;

const PLACEHOLDER = /\{([^{}]+)\}/g;

/** The placeholders in a text, known or not. */
export const placeholdersIn = (text: string): string[] => [...text.matchAll(PLACEHOLDER)].map((match) => match[1]);

/** Put values in. A placeholder with no value given stays as it is. */
export function fill(text: string, values: Partial<Record<TextValue, string>>): string {
  return text.replace(PLACEHOLDER, (all, name: string) => values[name as TextValue] ?? all);
}

/** Values that are entries themselves. Any text can use them. */
export const SHARED_VALUES = [
  { name: 'New York RSVP deadline', key: 'nyc.rsvp.deadlineDate' },
  { name: 'France RSVP deadline', key: 'france.rsvp.deadlineDate' },
] as const satisfies readonly { name: TextValue; key: string }[];

interface WithDeadlines {
  nyc: { rsvp: { deadlineDate: LocalizedString } };
  france: { rsvp: { deadlineDate: LocalizedString } };
}

/**
 * Put in the values that are entries themselves, so no page has to. The rest
 * are filled where they are shown, by the code that knows them.
 */
export function fillShared<Tree extends WithDeadlines>(tree: Tree): Tree {
  const values = (lang: 'en' | 'fr') => ({
    'New York RSVP deadline': tree.nyc.rsvp.deadlineDate[lang],
    'France RSVP deadline': tree.france.rsvp.deadlineDate[lang],
  });
  const [en, fr] = [values('en'), values('fr')];
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    if ('en' in node && typeof node.en === 'string' && 'fr' in node && typeof node.fr === 'string') {
      return { ...node, en: fill(node.en, en), fr: fill(node.fr, fr) };
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, walk(value)]));
  };
  return walk(tree) as Tree;
}
