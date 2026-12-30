import { expect, test } from '@playwright/test';
import { lineIsOff } from '../src/lib/admin/envelopes';
import { envelopeLine, withFirstLine } from '../src/lib/envelope-line';

const person = (firstName: string, lastName = '', isPlusOne = false) => ({ firstName, lastName, isPlusOne, aka: [] as string[], invitationTitle: '' });
const ada = person('Ada', 'Quill');
const bo = person('Bo', 'Quill');
const kit = person('Kit', 'Vale');
const unnamed = person('Ada Quill +1', '', true);

for (const [what, people, line] of [
  ['one person', [ada], 'Ada Quill'],
  ['one surname, by first name', [bo, ada], 'Ada & Bo Quill'],
  ['two surnames, by surname', [kit, ada], 'Ada Quill & Kit Vale'],
  ['an unnamed plus-one', [ada, unnamed], 'Ada Quill +1'],
  ['a named plus-one', [ada, person('Kit', 'Vale', true)], 'Ada Quill & Kit Vale'],
  ['stray spaces', [person('Ada ', ' Quill'), bo], 'Ada & Bo Quill'],
  ['no surname', [person('Ada')], 'Ada'],
  ['nobody with a name', [unnamed], null],
  ['nobody', [], null],
] as const) {
  test(`envelope line for ${what}`, () => expect(envelopeLine([...people])).toBe(line));
}

test('the new line goes first and nobody loses an old one', () => {
  expect(withFirstLine('New', ['Old'], ['Older', 'Old'])).toEqual(['New', 'Old', 'Older']);
  expect(withFirstLine('Old', ['Older', 'Old '])).toEqual(['Old', 'Older']);
  expect(withFirstLine(null, ['Old'])).toEqual(['Old']);
});

const checked: [string, Parameters<typeof lineIsOff>[1], boolean][] = [
  ['Ada & Bo Quill', [ada, bo], false],
  ['Ada, Bo & Kit Quill', [ada, bo], true],
  ['Ada Quill', [ada, bo], true],
  ['Ada Quill +1', [ada, unnamed], false],
  ['The Quill Family', [ada, bo], false],
  ['Bobby Quill', [{ ...bo, aka: ['Bobby'] }], false],
  ['Kit LeVale', [person('Kit', 'Le Vale')], false],
  ['', [ada], false],
];
for (const [line, people, off] of checked) {
  test(`"${line}" for ${people.length} ${off ? 'needs a look' : 'is fine'}`, () => expect(lineIsOff(line, people)).toBe(off));
}
