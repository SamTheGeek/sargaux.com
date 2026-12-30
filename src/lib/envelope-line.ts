/**
 * The addressee line for the people in a household, by the rules the printed invitations
 * used. The site and `scripts/lib/envelope-csv.mjs` share it. Node runs this file as it is
 * for the scripts, so it must have no imports and no TypeScript that needs compiling.
 */
export interface EnvelopeMember {
  firstName: string;
  lastName: string;
  title?: string;
  isPlusOne: boolean;
}

/** Returns "[Title ]First", never with a leading space when the title is empty. */
const formatFirstName = (firstName: string, title?: string): string => (title ? `${title} ${firstName}` : firstName);

/**
 *  1. Solo:             [Title] First Last
 *  2. Same last name:   [Title] First1 & [Title] First2 Last  (alphabetical by first)
 *  3. Mixed last names: [Title] First1 Last1 & [Title] First2 Last2  (alphabetical by last)
 */
export function formatEnvelopeName(members: Pick<EnvelopeMember, 'firstName' | 'lastName' | 'title'>[]): string {
  const lastNames = new Set(members.map((member) => member.lastName));
  if (lastNames.size === 1) {
    const first = [...members].sort((a, b) => a.firstName.localeCompare(b.firstName));
    return `${first.map((member) => formatFirstName(member.firstName, member.title)).join(' & ')} ${first[0].lastName}`.trim();
  }
  return [...members]
    .sort((a, b) => a.lastName.localeCompare(b.lastName))
    .map((member) => `${formatFirstName(member.firstName, member.title)} ${member.lastName}`.trim())
    .join(' & ');
}

/** True while a plus-one has no name of their own yet. */
export function isPlaceholderPlusOne(member: EnvelopeMember): boolean {
  if (!member.isPlusOne) return false;
  const hasPlaceholderName = /\+\s*1/.test(member.firstName) || /\+\s*1/.test(member.lastName);
  return !member.firstName || !member.lastName || member.lastName === 'TBD' || hasPlaceholderName;
}

/** Leaves out unnamed plus-ones and ends in " +1" for them. Null when nobody has a name. */
export function envelopeLine(people: EnvelopeMember[]): string | null {
  const everyone = people.map((person) => ({ ...person, firstName: person.firstName.trim(), lastName: person.lastName.trim() }));
  // By first name, so people with one surname come out in the same order every time.
  const named = everyone
    .filter((person) => person.firstName && !isPlaceholderPlusOne(person))
    .sort((a, b) => a.firstName.localeCompare(b.firstName));
  if (named.length === 0) return null;
  return everyone.some(isPlaceholderPlusOne) ? `${formatEnvelopeName(named)} +1` : formatEnvelopeName(named);
}

/** The first line is for new envelopes. The rest are kept so people can still log in with them. */
export const withFirstLine = (first: string | null, ...older: string[][]): string[] =>
  [...new Set([first ?? '', ...older.flat()].map((line) => line.trim()).filter(Boolean))];
