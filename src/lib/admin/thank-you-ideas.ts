/**
 * What to put beside a thank-you while writing it. Fixed rules, always in English.
 * Two of them matter most: never mention an amount, and never bring up France on a
 * card that anyone who isn't invited will read.
 */
import { listed } from './format';
import type { CardPerson, Gift, ThanksCard } from './thanks';

export interface Idea {
  title: string;
  hint: string;
  example?: string;
  /** Something to leave out, rather than something to write. */
  careful?: boolean;
}

type GiftKind = 'money' | 'card' | 'taken-as-cash' | 'on-its-way' | 'thing';

export function giftKind(gift: Pick<Gift, 'name' | 'amount' | 'deliveryStatus' | 'recordType'>): GiftKind {
  if (/^card$/i.test(gift.name.trim()) && gift.amount === null) return 'card';
  if (/\b(che(ck|que)s?|cash|money|fund|venmo|zelle|gift ?cards?)\b/i.test(gift.name)) return 'money';
  if (/\bcash/i.test(gift.deliveryStatus ?? '')) return 'taken-as-cash';
  if (/ship/i.test(gift.deliveryStatus ?? '')) return 'on-its-way';
  return 'thing';
}

const GIFT_IDEAS: Record<GiftKind, (names: string) => Omit<Idea, 'title'>> = {
  thing: (names) => ({
    hint: `Name it in a few plain words, then say where it lives or how you use it: ${names}.`,
    example: 'We used it that very weekend, and we thought of you.',
  }),
  money: () => ({
    hint: 'Say what it’s going towards. Don’t mention the amount.',
    example: 'Your generous gift is going towards something we’ll use for years.',
  }),
  card: () => ({ hint: 'They sent a card. Say what it meant to read it.', example: 'Your card made us smile, and we’ve kept it.' }),
  'taken-as-cash': (names) => ({
    hint: `It came as cash. Thank them for choosing it, but don’t say you’re using it unless you’ve bought it since: ${names}.`,
    example: 'Thank you for choosing something so thoughtful for our home.',
  }),
  'on-its-way': (names) => ({
    hint: `It hasn’t arrived yet, so say you’re looking forward to it: ${names}.`,
    example: 'We can’t wait to put it to use.',
  }),
};
const GIFT_ORDER = Object.keys(GIFT_IDEAS) as GiftKind[];

const namesOf = (people: CardPerson[]): string => listed(people.map((person) => person.firstName ?? person.name));

function franceIdea({ people, franceAhead }: ThanksCard): Idea[] {
  if (!franceAhead) return [];
  const having = (plan: CardPerson['france']) => people.filter((person) => person.france === plan);
  const uninvited = having('not-invited');
  if (uninvited.length === people.length) return [{ title: 'Leave France out', hint: 'Nobody on this card is invited.', careful: true }];
  if (uninvited.length > 0) return [{ title: 'Leave France out', hint: `Not invited: ${namesOf(uninvited)}.`, careful: true }];
  const declined = having('declined');
  if (declined.length > 0) return [{ title: 'Careful with France', hint: `Not coming: ${namesOf(declined)}.`, careful: true }];
  return having('no-reply').length > 0
    ? [{ title: 'Looking ahead', hint: 'All invited to France, but not everyone has replied.', example: 'We hope to see you in France in May.' }]
    : [{ title: 'Looking ahead', hint: 'All coming to France.', example: 'We can’t wait to see you in France.' }];
}

export function ideasFor(card: ThanksCard): Idea[] {
  const first = card.people.flatMap((person) => person.firstName ?? []);
  const unnamed = card.people.some((person) => person.firstName === null);
  const kinds = Map.groupBy(card.gifts, ({ gift }) => giftKind(gift));
  const came = card.people.some((person) => person.came);

  const about = GIFT_ORDER.flatMap((kind): Idea[] => {
    const own = kinds.get(kind);
    return own ? [{ title: 'The gift', ...GIFT_IDEAS[kind](own.map(({ gift }) => gift.name).join('; ')) }] : [];
  });
  if (card.gifts.length > 1) about[0] = { ...about[0], hint: `They gave ${card.gifts.length} gifts, so name each one. ${about[0].hint}` };

  return [
    {
      title: 'Greeting',
      hint: unnamed ? 'Someone here has no name on record. Find out who they are first.' : 'First names, or whatever you call them.',
      example: first.length > 0 ? `Dear ${listed(first)},` : undefined,
    },
    ...about,
    ...(came
      ? [
          {
            title: card.gifts.length > 0 ? 'A moment from the day' : 'Thank them for coming',
            hint: 'One thing they said or did, or where you saw them.',
            example: 'It meant so much to look up and see you there.',
          },
        ]
      : card.happened
        ? [{ title: 'You missed them', hint: 'They couldn’t be there.', example: 'We missed you, and we were thinking of you that day.' }]
        : []),
    ...franceIdea(card),
    { title: 'Sign off', hint: 'From both of you.', example: 'With love, Margaux & Sam' },
  ];
}
