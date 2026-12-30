import { test, expect } from '@playwright/test';
import { rsvpNotification, sendProwl } from '../src/lib/prowl';
import type { RSVPSubmission } from '../src/types';

const KEY = 'a'.repeat(40);
const GUEST_ID = '00000000-0000-4000-8000-000000000001';

const reply = (attending: Record<string, boolean>, rest: Partial<RSVPSubmission> = {}): RSVPSubmission => ({
  event: 'france',
  guestsAttending: Object.entries(attending).map(([name, coming]) => ({ name, attending: coming })),
  eventsAttending: [],
  ...rest,
});

test.describe('Prowl: what the notification says', () => {
  const cases: [string, RSVPSubmission, string[] | null, string, string][] = [
    [
      'some coming, for both nights',
      reply({ 'Robin Marchetti': true, 'Noa Lindqvist': false }, { details: { accommodation: 'yes' } }),
      null,
      'France RSVP: 1 of 2 coming',
      'Coming: Robin Marchetti\nNot coming: Noa Lindqvist\nStaying Friday and Saturday',
    ],
    [
      'everyone coming, for one night',
      reply(
        { 'Robin Marchetti': true, 'Noa Lindqvist': true },
        { details: { accommodation: 'yes', stayingFriday: false, stayingSaturday: true } }
      ),
      null,
      'France RSVP: 2 of 2 coming',
      'Coming: Robin Marchetti, Noa Lindqvist\nStaying Saturday',
    ],
    [
      'one guest coming without a room',
      reply({ 'Robin Marchetti': true }, { details: { accommodation: 'no' } }),
      null,
      'France RSVP: coming',
      'Coming: Robin Marchetti\nNot staying at the Village',
    ],
    [
      'nobody coming, ignoring a leftover room request',
      reply({ 'Robin Marchetti': false }, { details: { accommodation: 'yes' } }),
      null,
      'France RSVP: not coming',
      'Not coming: Robin Marchetti',
    ],
    [
      'a changed reply',
      reply({ 'Robin Marchetti': true, 'Noa Lindqvist': false }),
      ['Robin Marchetti', 'Noa Lindqvist'],
      'France RSVP changed: 1 of 2 coming',
      'Coming: Robin Marchetti\nNot coming: Noa Lindqvist\nBefore: Robin Marchetti, Noa Lindqvist',
    ],
    [
      'a change from a decline, for New York',
      reply({ 'Robin Marchetti': true }, { event: 'nyc' }),
      [],
      'NYC RSVP changed: coming',
      'Coming: Robin Marchetti\nBefore: nobody coming',
    ],
  ];
  for (const [title, submission, before, event, description] of cases) {
    test(title, () => {
      expect(rsvpNotification(submission, GUEST_ID, before)).toEqual({
        event,
        description,
        url: `https://sargaux.com/admin/guests/${GUEST_ID}`,
      });
    });
  }

  test('messages and dietary needs are mentioned, never quoted', () => {
    const { event, description } = rsvpNotification(
      reply({ 'Robin Marchetti': true }, { message: 'SECRET-A', dietary: 'SECRET-B', details: { allergens: 'SECRET-C' } }),
      GUEST_ID,
      null
    );
    expect(description).toContain('Left a message');
    expect(description).toContain('Listed dietary needs');
    expect(event + description).not.toContain('SECRET');
  });
});

test.describe('Prowl: sending', () => {
  const notification = rsvpNotification(reply({ 'Robin Marchetti': true }), GUEST_ID, null);
  const answer = (status: number, result?: object) => () =>
    Promise.resolve(Response.json({ notifications: [{ apikey: KEY, ...result }] }, { status }));
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));

  let logged: string;
  let savedKey: string | undefined;
  let savedError: typeof console.error;
  test.beforeEach(() => {
    logged = '';
    savedKey = process.env.PROWL_API_KEY;
    savedError = console.error;
    process.env.PROWL_API_KEY = KEY;
    console.error = (...args: unknown[]) => void (logged += args.map(String).join(' '));
  });
  test.afterEach(() => {
    console.error = savedError;
    if (savedKey === undefined) delete process.env.PROWL_API_KEY;
    else process.env.PROWL_API_KEY = savedKey;
  });

  /** Answers each try in turn, and keeps what was sent. */
  function fakeProwl(...answers: ((init?: RequestInit) => Promise<Response>)[]) {
    const sent: { key: string | null; body: Record<string, unknown> }[] = [];
    const send: typeof fetch = async (_url, init) => {
      sent.push({ key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
      return answers[sent.length - 1](init);
    };
    return { sent, send };
  }

  test('sends nothing without a key', async () => {
    delete process.env.PROWL_API_KEY;
    const { sent, send } = fakeProwl();
    expect(await sendProwl(notification, { fetch: send })).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test('sends the notification, with a new idempotency key each time', async () => {
    const { sent, send } = fakeProwl(answer(200, { status: 'sent' }), answer(200, { status: 'sent' }));
    expect(await sendProwl(notification, { fetch: send })).toBe(true);
    expect(await sendProwl(notification, { fetch: send })).toBe(true);
    expect(sent[0].body).toEqual({ apikeys: [KEY], application: 'Chez Sargaux', ...notification });
    expect(sent[0].key).toBeTruthy();
    expect(sent[1].key).not.toBe(sent[0].key);
    expect(logged).toBe('');
  });

  const failures: [string, (init?: RequestInit) => Promise<Response>, number, string][] = [
    ['a refused key inside a 200', answer(200, { status: 'error', error: 'invalid_api_key' }), 1, 'invalid_api_key'],
    ['a server error inside a 200', answer(200, { status: 'error', error: 'server_error' }), 2, 'server_error'],
    ['a 4xx', answer(429), 1, 'HTTP 429'],
    ['a 5xx', answer(500), 2, 'HTTP 500'],
    ['a timeout', hang, 2, 'TimeoutError'],
    ['a network error', () => Promise.reject(new TypeError(`failed for ${KEY}`)), 2, 'TypeError'],
  ];
  for (const [title, respond, tries, reason] of failures) {
    test(`${title}: ${tries === 1 ? 'no retry' : 'one retry with the same key'}, and it only logs`, async () => {
      const { sent, send } = fakeProwl(respond, respond);
      expect(await sendProwl(notification, { fetch: send, timeoutMs: 20 })).toBe(false);
      expect(sent).toHaveLength(tries);
      expect(new Set(sent.map((request) => request.key)).size).toBe(1);
      expect(logged).toContain(reason);
      expect(logged).not.toContain(KEY);
      expect(logged).not.toContain('Marchetti');
    });
  }

  test('a retry that works counts as sent', async () => {
    const { send } = fakeProwl(answer(503), answer(200, { status: 'sent' }));
    expect(await sendProwl(notification, { fetch: send })).toBe(true);
  });
});
