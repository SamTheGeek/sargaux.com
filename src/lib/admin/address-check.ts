/**
 * Checks a postal address with Google before it is saved. See docs/address-check.md.
 *
 * GOOGLE_ADDRESS_KEY is the on switch, and the daily cap is set on it in Google Cloud.
 * Only the address is sent, never a name, and neither it nor Google's answer is logged.
 * Google allows keeping a corrected address once a person has confirmed it, so nothing
 * here saves anything: the household page asks first.
 */

export interface TypedAddress {
  address: string;
  apartment: string;
}

export type AddressCheck =
  | { result: 'fine' }
  /** Something to ask about: a correction, an apartment, or both. */
  | { result: 'ask'; suggestion?: TypedAddress; apartment?: 'missing' | 'unknown' }
  | { result: 'not-found'; problems: string[] }
  /** Saved all the same. `message` says why. */
  | { result: 'unchecked'; message: string };

const URL = 'https://addressvalidation.googleapis.com/v1:validateAddress';
const TIMEOUT_MS = 3_000;
/** Google's own limit. */
const MAX_LENGTH = 280;

export const addressCheckEnabled = (): boolean => Boolean(process.env.GOOGLE_ADDRESS_KEY);

// ── Countries ───────────────────────────────────────────────────────────────

/** https://developers.google.com/maps/documentation/address-validation/coverage */
const COVERED = new Set(
  'AR AT AU BE BG BR CA CH CL CO CZ DE DK EE ES FI FR GB HR HU IE IN IT JP LT LU LV MX MY NL NO NZ PL PR PT SE SG SI SK US'.split(' ')
);
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Every country's English and French name, and what else people write. */
const REGIONS = (() => {
  const regions = new Map<string, string>();
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  for (const language of ['en', 'fr']) {
    const names = new Intl.DisplayNames(language, { type: 'region', fallback: 'none' });
    for (const code of letters.flatMap((first) => letters.map((second) => first + second))) {
      const name = names.of(code);
      if (name && !regions.has(fold(name))) regions.set(fold(name), code);
    }
  }
  for (const name of ['usa', 'us', 'u s a', 'u s', 'united states of america']) regions.set(name, 'US');
  for (const name of ['uk', 'u k', 'great britain', 'england', 'scotland', 'wales', 'northern ireland']) regions.set(name, 'GB');
  // Far more likely to be the state.
  regions.delete('georgia');
  return regions;
})();

interface Parts {
  /** Without the country. */
  lines: string[];
  /** As it was typed, or empty. */
  country: string;
  region?: string;
}

function split(address: string): Parts {
  const lines = address.split(/[,\n]/).map((part) => part.trim()).filter(Boolean);
  const region = REGIONS.get(fold(lines.at(-1) ?? ''));
  return region && lines.length > 1 ? { lines: lines.slice(0, -1), country: lines.at(-1)!, region } : { lines, country: '' };
}

const countryName = (region: string): string => (new Intl.DisplayNames('en', { type: 'region' }).of(region) ?? region).toUpperCase();

// ── Google's answer ─────────────────────────────────────────────────────────

interface Component {
  componentName?: { text?: string };
  componentType?: string;
  confirmationLevel?: string;
  inferred?: boolean;
  spellCorrected?: boolean;
  replaced?: boolean;
}

export interface GoogleAnswer {
  result?: {
    verdict?: { validationGranularity?: string };
    address?: {
      formattedAddress?: string;
      postalAddress?: { regionCode?: string };
      addressComponents?: Component[];
      missingComponentTypes?: string[];
      unresolvedTokens?: string[];
    };
    metadata?: { poBox?: boolean };
    uspsData?: { dpvConfirmation?: string };
  };
}

const SAME_WORD: Record<string, string> = {
  street: 'st', avenue: 'ave', av: 'ave', road: 'rd', boulevard: 'blvd', bd: 'blvd', drive: 'dr', lane: 'ln', place: 'pl', court: 'ct',
  terrace: 'ter', parkway: 'pkwy', highway: 'hwy', square: 'sq', circle: 'cir', north: 'n', south: 's', east: 'e', west: 'w',
};
const words = (text: string): string[] =>
  (text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => SAME_WORD[word] ?? word);
const hasWords = (text: string, part: string): boolean => {
  const known = new Set(words(text));
  return words(part).every((word) => known.has(word));
};
const sameWords = (a: string, b: string): boolean => words(a).join(' ') === words(b).join(' ');
/** "Apt 4B", "#4B" and "4B" are one apartment. */
const flat = (text: string): string => words(text).filter((word) => !['apt', 'apartment', 'unit', 'suite', 'ste', 'no'].includes(word)).join('');

const MISSING: Record<string, string> = { street_number: 'the house number', route: 'the street', locality: 'the town', postal_town: 'the town', postal_code: 'the postcode' };
/** Google found the building itself, or a box or apartment in it. */
const FOUND = new Set(['PREMISE', 'SUB_PREMISE']);

/** What to ask, if anything. */
export function readAnswer(typed: TypedAddress, { result }: GoogleAnswer): AddressCheck {
  const { country, region: typedRegion } = split(typed.address);
  const { formattedAddress = '', postalAddress, addressComponents = [], missingComponentTypes = [], unresolvedTokens = [] } = result?.address ?? {};
  const region = typedRegion ?? postalAddress?.regionCode;
  const dpv = result?.uspsData?.dpvConfirmation;
  const textOf = (one: Component) => one.componentName?.text ?? '';
  const unit = addressComponents.find((one) => one.componentType === 'subpremise');
  const suspicious = (one: Component) => one.confirmationLevel === 'UNCONFIRMED_AND_SUSPICIOUS';

  const isUnit = (text: string) => typed.apartment !== '' && flat(typed.apartment).includes(flat(text));
  const strange = [...unresolvedTokens, ...addressComponents.filter((one) => one !== unit && suspicious(one)).map(textOf)];
  const problems = [
    ...strange.filter((text) => !isUnit(text)).map((text) => `It doesn’t recognize “${text}”.`),
    ...missingComponentTypes.filter((type) => type !== 'subpremise').map((type) => `It is missing ${MISSING[type] ?? `the ${type.replaceAll('_', ' ')}`}.`),
  ];
  // A post office box is no building, so USPS alone can vouch for it.
  const unproven = result?.metadata?.poBox ? false : dpv !== 'Y' && !FOUND.has(result?.verdict?.validationGranularity ?? '');
  if (problems.length > 0 || dpv === 'N' || unproven || !formattedAddress) return { result: 'not-found', problems: [...new Set(problems)] };

  let apartment: 'missing' | 'unknown' | undefined;
  if (strange.some(isUnit) || (unit && suspicious(unit))) apartment = 'unknown';
  else if (dpv === 'S' || dpv === 'D') apartment = unit || typed.apartment ? 'unknown' : 'missing';
  else if (missingComponentTypes.includes('subpremise') && !typed.apartment) apartment = 'missing';

  const whole = `${typed.address} ${typed.apartment}`;
  const corrected = addressComponents.some(
    (one) =>
      one !== unit &&
      one.componentType !== 'postal_code_suffix' &&
      (one.replaced || one.spellCorrected || (one.inferred && formattedAddress.includes(textOf(one)) && !hasWords(whole, textOf(one))))
  );
  const suggestion = corrected ? suggest(typed, { formattedAddress, region, country, unit: unit && textOf(unit) }) : undefined;
  const useful = suggestion && !sameWords(suggestion.address, typed.address) ? suggestion : undefined;
  return useful || apartment ? { result: 'ask', suggestion: useful, apartment } : { result: 'fine' };
}

/** Google's version, written the way the addresses here are: country in capitals, apartment apart, five-digit ZIP. */
function suggest(typed: TypedAddress, google: { formattedAddress: string; region?: string; country: string; unit?: string }): TypedAddress {
  let lines = split(google.formattedAddress).lines;
  let { apartment } = typed;
  if (google.region === 'US') {
    lines = lines.map((line) => line.replace(/\b(\d{5})-\d{4}$/, '$1'));
    const at = google.unit ? lines.findIndex((line) => line.endsWith(google.unit!)) : -1;
    if (at >= 0) {
      lines[at] = lines[at].slice(0, -google.unit!.length).replace(/[\s#]+$/, '');
      if (flat(google.unit!) !== flat(typed.apartment)) apartment = google.unit!;
    }
  }
  const country = google.country || (google.region ? countryName(google.region) : '');
  return { address: [...lines, country].filter(Boolean).join(', '), apartment };
}

// ── Asking Google ───────────────────────────────────────────────────────────

const UNAVAILABLE = 'The address couldn’t be checked just now, so it was saved without a check.';

/** Never throws: a problem at Google must not stop anyone saving. */
export async function checkAddress(
  typed: TypedAddress,
  { fetch: send = fetch, timeoutMs = TIMEOUT_MS }: { fetch?: typeof fetch; timeoutMs?: number } = {}
): Promise<AddressCheck> {
  const key = process.env.GOOGLE_ADDRESS_KEY;
  if (!key) return { result: 'unchecked', message: 'Checking addresses is turned off.' };
  const { lines, region } = split(typed.address);
  if (region && !COVERED.has(region)) {
    return { result: 'unchecked', message: `Google can’t check addresses in ${new Intl.DisplayNames('en', { type: 'region' }).of(region)}, so this one was saved without a check.` };
  }
  // Only US answers say anything useful about an apartment. Elsewhere it is mostly "not recognized".
  if (region === 'US' && typed.apartment) lines.splice(1, 0, /^\w{1,5}$/.test(typed.apartment) ? `# ${typed.apartment}` : typed.apartment);
  if (lines.join('').length > MAX_LENGTH) return { result: 'unchecked', message: 'This address is too long to check, so it was saved without a check.' };

  let problem: string;
  try {
    const response = await send(URL, {
      method: 'POST',
      // In a header, so the key never appears in an address or a log of one.
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify({ address: { regionCode: region, addressLines: lines } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return readAnswer(typed, (await response.json()) as GoogleAnswer);
    problem = `HTTP ${response.status}`;
  } catch (error) {
    problem = error instanceof Error ? error.name : 'unknown error';
  }
  console.error(`Address check failed (non-fatal): ${problem}`);
  return { result: 'unchecked', message: UNAVAILABLE };
}
