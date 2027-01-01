/** What is sent to Google about an address, and what its answer turns into. Google itself is never called. */
import { expect, test } from '@playwright/test';
import { checkAddress, readAnswer, type GoogleAnswer, type TypedAddress } from '../src/lib/admin/address-check';

const FRENCH = '1 Rue Inventée, 75000 Paris, FRANCE';
const AMERICAN = '5 Elm Street, Springfield, NY 10000, UNITED STATES';
type Address = NonNullable<NonNullable<GoogleAnswer['result']>['address']>;
const answer = (address: Address, rest: Partial<NonNullable<GoogleAnswer['result']>> = {}): GoogleAnswer => ({
  result: { verdict: { validationGranularity: 'PREMISE' }, address: { formattedAddress: '1 Rue Inventée, 75000 Paris, France', ...address }, ...rest },
});
const part = (componentType: string, text: string, flags = {}) => ({ componentType, componentName: { text }, confirmationLevel: 'CONFIRMED', ...flags });
const american = (street: string, zip = '10000-1234') => `${street}, Springfield, NY ${zip}, USA`;
const usps = (dpvConfirmation: string) => ({ uspsData: { dpvConfirmation } });

test.describe('what the answer means', () => {
  const cases: [string, TypedAddress, GoogleAnswer, ReturnType<typeof readAnswer>][] = [
    ['fine as typed', { address: FRENCH, apartment: '' }, answer({ addressComponents: [part('route', 'Rue Inventée')] }), { result: 'fine' }],
    [
      'only abbreviations, ZIP+4 and the apartment’s style differ',
      { address: AMERICAN, apartment: '4b' },
      answer(
        { formattedAddress: american('5 Elm St APT 4B'), addressComponents: [part('subpremise', 'APT 4B'), part('postal_code_suffix', '1234', { inferred: true }), part('route', 'Elm St', { replaced: true })] },
        usps('Y')
      ),
      { result: 'fine' },
    ],
    [
      'something worked out that the suggestion doesn’t show, such as a region',
      { address: FRENCH, apartment: '' },
      answer({ addressComponents: [part('administrative_area_level_1', 'Île-de-France', { inferred: true })] }),
      { result: 'fine' },
    ],
    [
      'a wrong postcode',
      { address: '1 Rue Inventée, 75999 Paris, FRANCE', apartment: '12' },
      answer({ addressComponents: [part('postal_code', '75000', { replaced: true })] }),
      { result: 'ask', suggestion: { address: FRENCH, apartment: '12' }, apartment: undefined },
    ],
    [
      'a missing country',
      { address: '1 Rue Inventée, 75000 Paris', apartment: '' },
      answer({ postalAddress: { regionCode: 'FR' }, addressComponents: [part('country', 'France', { inferred: true })] }),
      { result: 'ask', suggestion: { address: FRENCH, apartment: '' }, apartment: undefined },
    ],
    [
      'an apartment typed into the address moves to its own field',
      { address: '5 Elm Street Apt 4B, Sprngfield, NY 10000, UNITED STATES', apartment: '' },
      answer({ formattedAddress: american('5 Elm Street APT 4B'), addressComponents: [part('subpremise', 'APT 4B'), part('locality', 'Springfield', { spellCorrected: true })] }, usps('Y')),
      { result: 'ask', suggestion: { address: AMERICAN, apartment: 'APT 4B' }, apartment: undefined },
    ],
    [
      'a missing apartment',
      { address: AMERICAN, apartment: '' },
      answer({ formattedAddress: american('5 Elm Street'), missingComponentTypes: ['subpremise'] }, usps('D')),
      { result: 'ask', suggestion: undefined, apartment: 'missing' },
    ],
    [
      'an apartment USPS doesn’t know',
      { address: AMERICAN, apartment: '99' },
      answer({ formattedAddress: american('5 Elm Street # 99'), addressComponents: [part('subpremise', '# 99')] }, usps('S')),
      { result: 'ask', suggestion: undefined, apartment: 'unknown' },
    ],
    [
      'no apartment asked for abroad when there is one, as it wasn’t sent',
      { address: FRENCH, apartment: '3' },
      answer({ missingComponentTypes: ['subpremise'] }),
      { result: 'fine' },
    ],
    [
      'words it doesn’t know, and no house number',
      { address: 'Lieu-dit Xyzzy, 75000 Paris, FRANCE', apartment: '' },
      answer({ unresolvedTokens: ['Xyzzy'], missingComponentTypes: ['street_number'] }),
      { result: 'not-found', problems: ['It doesn’t recognize “Xyzzy”.', 'It is missing the house number.'] },
    ],
    [
      'a street but not that house',
      { address: FRENCH, apartment: '' },
      answer({}, { verdict: { validationGranularity: 'PREMISE_PROXIMITY' } }),
      { result: 'not-found', problems: [] },
    ],
    ['an address USPS can’t deliver to', { address: AMERICAN, apartment: '' }, answer({ formattedAddress: american('5 Elm Street') }, usps('N')), { result: 'not-found', problems: [] }],
    [
      'a post office box',
      { address: 'PO Box 7, Springfield, NY 10000, UNITED STATES', apartment: '' },
      answer({ formattedAddress: american('PO Box 7') }, { ...usps('Y'), metadata: { poBox: true }, verdict: { validationGranularity: 'OTHER' } }),
      { result: 'fine' },
    ],
    ['an empty answer', { address: FRENCH, apartment: '' }, {}, { result: 'not-found', problems: [] }],
  ];
  for (const [name, typed, given, expected] of cases) test(name, () => expect(readAnswer(typed, given)).toEqual(expected));
});

test.describe('asking', () => {
  test.beforeEach(() => {
    process.env.GOOGLE_ADDRESS_KEY = 'invented-key';
  });
  test.afterEach(() => {
    delete process.env.GOOGLE_ADDRESS_KEY;
  });
  const google = (respond: () => Response | Promise<Response>) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const send = (async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return respond();
    }) as typeof fetch;
    return { calls, send };
  };

  test('sends the country as a code and the key outside the address', async () => {
    const { calls, send } = google(() => Response.json(answer({})));
    await checkAddress({ address: AMERICAN, apartment: '4' }, { fetch: send });
    await checkAddress({ address: FRENCH, apartment: '4' }, { fetch: send });
    await checkAddress({ address: '9 Oak Road, Atlanta, Georgia', apartment: '' }, { fetch: send });
    expect(calls.map(({ init }) => JSON.parse(String(init.body)).address)).toEqual([
      { regionCode: 'US', addressLines: ['5 Elm Street', '# 4', 'Springfield', 'NY 10000'] },
      { regionCode: 'FR', addressLines: ['1 Rue Inventée', '75000 Paris'] },
      { addressLines: ['9 Oak Road', 'Atlanta', 'Georgia'] },
    ]);
    expect(calls[0].url).not.toContain('invented-key');
    expect(new Headers(calls[0].init.headers).get('x-goog-api-key')).toBe('invented-key');
  });

  test('an address it can’t check is never sent', async () => {
    const { calls, send } = google(() => Response.json({}));
    expect(await checkAddress({ address: '1 Avenue Inventée, 98000, MONACO', apartment: '' }, { fetch: send })).toMatchObject({ result: 'unchecked', message: expect.stringContaining('Monaco') });
    expect(await checkAddress({ address: `${'a'.repeat(300)}, FRANCE`, apartment: '' }, { fetch: send })).toMatchObject({ result: 'unchecked' });
    delete process.env.GOOGLE_ADDRESS_KEY;
    expect(await checkAddress({ address: FRENCH, apartment: '' }, { fetch: send })).toMatchObject({ result: 'unchecked' });
    expect(calls).toHaveLength(0);
  });

  test('over the cap, down, slow or garbled, it says so and logs no address', async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      const slow: typeof fetch = (_url, init) =>
        new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
      const failures = [
        google(() => new Response(FRENCH, { status: 429 })).send,
        google(() => Promise.reject(new TypeError(FRENCH))).send,
        google(() => new Response('<html>')).send,
        slow,
      ];
      for (const send of failures) {
        expect(await checkAddress({ address: FRENCH, apartment: '' }, { fetch: send, timeoutMs: 20 })).toMatchObject({ result: 'unchecked' });
      }
    } finally {
      console.error = original;
    }
    expect(logged).toHaveLength(4);
    expect(logged.join()).not.toMatch(/Inventée|invented-key/);
  });
});
