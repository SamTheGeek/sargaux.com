/** What the writer suggests, and above all what it never does. */
import { expect, test } from '@playwright/test';
import { giftKind, ideasFor } from '../src/lib/admin/thank-you-ideas';
import { writeInFrench, type CardPerson, type Gift, type ThanksCard } from '../src/lib/admin/thanks';

const person = (rest: Partial<CardPerson> = {}): CardPerson => ({ id: 'a', name: 'Ada Quill', firstName: 'Ada', came: true, gave: true, thanked: false, france: 'coming', updatedAt: '', ...rest });
const bo = (rest: Partial<CardPerson> = {}) => person({ id: 'b', name: 'Bo Quill', firstName: 'Bo', ...rest });
const gift = (name: string, rest: Partial<Gift> = {}) => ({ gift: { name, amount: null, deliveryStatus: null, recordType: null, ...rest } as Gift, from: ['Ada Quill'], alsoFrom: [] });
const card = (rest: Partial<ThanksCard> = {}): ThanksCard => ({
  id: 'home', wedding: 'nyc', people: [person(), bo()], gifts: [gift('Lamp')], happened: true, franceAhead: true, inFrench: false,
  home: { id: 'home', lines: [], address: null }, elsewhere: [], ...rest,
});
const titles = (one: ThanksCard) => ideasFor(one).map(({ title }) => title);
const words = (one: ThanksCard) => JSON.stringify(ideasFor(one));

test('kinds of gift', () => {
  const kind = (name: string, rest: Partial<Gift> = {}) => giftKind(gift(name, rest).gift);
  expect(kind('Lamp')).toBe('thing');
  for (const name of ['Check', 'Cash (literally)', 'Cash gift', 'Honeymoon fund', 'Amazon gift card']) expect(kind(name), name).toBe('money');
  expect(kind('Card')).toBe('card');
  expect(kind('Cashmere throw')).toBe('thing');
  expect(kind('Lamp', { deliveryStatus: 'Redeemed for cash' })).toBe('taken-as-cash');
  expect(kind('Lamp', { deliveryStatus: 'Cash received (needs purchase)' })).toBe('taken-as-cash');
  expect(kind('Lamp', { deliveryStatus: 'Ready to ship' })).toBe('on-its-way');
});

test('the usual card goes from greeting to signing off', () => {
  expect(titles(card())).toEqual(['Greeting', 'The gift', 'A moment from the day', 'Looking ahead', 'Sign off']);
  expect(words(card())).toContain('Dear Ada and Bo,');
});

test('an amount is never repeated', () => {
  const text = words(card({ gifts: [gift('Check', { amount: 437 })] }));
  expect(text).toContain('Don’t mention the amount');
  expect(text).not.toContain('437');
});

test('several gifts, no gift, and a gift from someone who didn’t come', () => {
  expect(words(card({ gifts: [gift('Lamp'), gift('Check')] }))).toContain('They gave 2 gifts');
  expect(titles(card({ gifts: [] }))).toEqual(['Greeting', 'Thank them for coming', 'Looking ahead', 'Sign off']);
  const away = [person({ came: false }), bo({ came: false })];
  expect(titles(card({ people: away }))).toContain('You missed them');
  // Before the wedding nobody has missed it yet.
  expect(titles(card({ people: away, happened: false }))).toEqual(['Greeting', 'The gift', 'Looking ahead', 'Sign off']);
});

test('France is only brought up when everyone on the card is invited and nobody said no', () => {
  const france = (one: CardPerson['france'], two: CardPerson['france']) => ideasFor(card({ people: [person({ france: one }), bo({ france: two })] })).filter(({ title }) => /France|ahead/.test(title));
  expect(france('coming', 'coming')).toMatchObject([{ example: 'We can’t wait to see you in France.' }]);
  expect(france('coming', 'no-reply')).toMatchObject([{ example: 'We hope to see you in France in May.' }]);
  for (const [one, two, hint] of [
    ['coming', 'not-invited', 'Not invited: Bo.'],
    ['not-invited', 'not-invited', 'Nobody on this card is invited.'],
    ['declined', 'not-invited', 'Not invited: Bo.'],
    ['declined', 'coming', 'Not coming: Ada.'],
  ] as const) {
    const [idea, ...more] = france(one, two);
    expect(more).toEqual([]);
    expect(idea).toMatchObject({ careful: true, hint });
    expect(idea.example).toBeUndefined();
  }
  expect(titles(card({ franceAhead: false }))).not.toContain('Looking ahead');
});

test('a plus-one nobody named is pointed out, not greeted', () => {
  const text = words(card({ people: [person(), bo({ name: 'Ada +1', firstName: null })] }));
  expect(text).toContain('no name on record');
  expect(text).toContain('Dear Ada,');
});

test('French is for a gift marked so, or else for someone in France', () => {
  expect(writeInFrench([null], ['USA', 'FRANCE'])).toBe(true);
  expect(writeInFrench(['English'], ['FRANCE'])).toBe(false);
  expect(writeInFrench(['French'], ['USA'])).toBe(true);
  expect(writeInFrench([], ['CANADA', null])).toBe(false);
});
