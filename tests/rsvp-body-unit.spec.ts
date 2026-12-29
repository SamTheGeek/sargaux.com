/** What `POST /api/rsvp` lets through before it looks at the guest. */
import { expect, test } from '@playwright/test';
import { readRsvpBody } from '../src/lib/rsvp-body';

const read = (body: string) => readRsvpBody(new Request('http://localhost:1213/api/rsvp', { method: 'POST', body }));
const GUEST = { guestId: 'a', name: 'Ada Quill', attending: true };
const FORM = { event: 'france', guestsAttending: [GUEST], eventsAttending: ['one', 'two'], dietary: 'Vegan', details: { accommodation: 'yes' }, sendConfirmation: true };

test('the form arrives unchanged, without unknown fields or repeated events', async () => {
  expect(await read(JSON.stringify(FORM))).toEqual({ body: FORM });
  const padded = { ...FORM, junk: 'x', guestsAttending: [{ ...GUEST, junk: 'x' }], eventsAttending: ['one', 'one', 'two'] };
  expect(await read(JSON.stringify(padded))).toEqual({ body: FORM });
});

for (const [what, body] of [
  ['an oversized body', JSON.stringify({ ...FORM, junk: 'x'.repeat(70_000) })],
  ['no JSON object', 'null'],
  ['a NUL character', JSON.stringify({ ...FORM, message: 'a\0b' })],
  ['half a character', JSON.stringify({ ...FORM, message: '\ud800' })],
  ['an answer that is text', JSON.stringify({ ...FORM, guestsAttending: [{ ...GUEST, attending: 'false' }] })],
  ['an empty guest', JSON.stringify({ ...FORM, guestsAttending: [null] })],
] as const) {
  test(`${what} is refused`, async () => {
    expect(await read(body)).toEqual({ error: expect.any(String) });
  });
}
