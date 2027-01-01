/** Whether a household's first envelope line still says who lives there. */
import { envelopeTokens } from '../envelope-name';
import { envelopeLine, isPlaceholderPlusOne } from '../envelope-line';
import type { GuestRow } from '../store/changes';

type Member = Pick<GuestRow, 'firstName' | 'lastName' | 'isPlusOne' | 'aka' | 'invitationTitle'>;

/**
 * True when the line names someone who isn't in the household, or leaves out someone who is.
 * A line written another way ("The Sample Family", a nickname they go by) is left alone where we can tell.
 */
export function lineIsOff(line: string, people: Member[]): boolean {
  const named = people.filter((person) => !isPlaceholderPlusOne(person));
  if (!line.trim() || named.length === 0) return false;
  const written = envelopeTokens(line);
  if (written.some((token) => ['the', 'family', 'famille'].includes(token))) return false;
  const tokensOf = (person: Member) => new Set(envelopeTokens([person.firstName, person.lastName, person.invitationTitle, ...person.aka].join(' ')));
  const everyone = new Set(people.flatMap((person) => [...tokensOf(person)]));
  // A two-word surname may be typed closed up.
  const joined = new Set(people.map((person) => envelopeTokens(person.lastName).join('')));
  if (written.some((token) => !everyone.has(token) && !joined.has(token))) return true;
  return named.some((person) => {
    const first = envelopeTokens([person.firstName, ...person.aka.map((name) => name.split(' ')[0])].join(' '));
    return !first.some((token) => written.includes(token));
  });
}

export const suggestedLine = (people: Member[]): string | null => envelopeLine(people);
