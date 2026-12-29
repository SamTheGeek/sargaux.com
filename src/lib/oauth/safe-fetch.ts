/**
 * Fetches a small JSON document from a public web server and nothing else: no
 * redirects, no private or special addresses, a size limit and a time limit.
 *
 * The address is checked inside the connection's own DNS lookup, so the address
 * that was checked is the address that is used. Checking first and fetching
 * afterwards would let a second DNS answer slip through.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { get, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';

export const MAX_DOCUMENT_BYTES = 5 * 1024;
const TIMEOUT_MS = 5_000;

const special = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
] as const) special.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !special.check(address, 'ipv4');
    case 6:
      // Outside 2000::/3 lies everything local, plus addresses that wrap an IPv4 one.
      return globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6');
    default:
      return false;
  }
}

/** A DNS lookup that fails if any answer is not a public address. */
export const publicLookup: NonNullable<RequestOptions['lookup']> = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, answers: LookupAddress[]) => {
    if (error) return callback(error, '', 0);
    if (answers.length === 0 || !answers.every(({ address }) => isPublicAddress(address))) {
      return callback(new Error(`${hostname} does not resolve to a public address`), '', 0);
    }
    if (options.all) return callback(null, answers);
    callback(null, answers[0].address, answers[0].family);
  });
};

export async function fetchPublicJson(address: string): Promise<unknown> {
  const url = new URL(address);
  // Node skips the lookup for a literal IP address, so those are refused here.
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('Not a public https address');
  }
  const text = await new Promise<string>((resolve, reject) => {
    const request = get(
      url,
      {
        lookup: publicLookup,
        agent: false,
        headers: { Accept: 'application/json', 'User-Agent': 'oauth-client-metadata-fetcher' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (response) => {
        response.on('error', reject);
        const stop = (reason: string) => {
          reject(new Error(reason));
          request.destroy();
        };
        // Anything but 200 is refused, which includes every redirect.
        if (response.statusCode !== 200) return stop(`Status ${response.statusCode}`);
        const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
        if (type !== 'application/json') return stop('Not JSON');
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_DOCUMENT_BYTES) return stop('Too large');
          chunks.push(chunk);
        });
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    request.on('error', reject);
  });
  return JSON.parse(text);
}
