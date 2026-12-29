/**
 * A passkey in software, plus the smallest browser needed to call our
 * endpoints: one cookie jar and one origin.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type { APIRoute } from 'astro';
import type { AccessContext } from '../src/lib/admin/http';
import { LOCAL_SITE } from '../src/lib/admin/site';

const b64 = (data: Uint8Array | string) => Buffer.from(data).toString('base64url');
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

/** What to get wrong on purpose. */
export interface Faults {
  origin?: string;
  rpId?: string;
  noUserVerification?: boolean;
}

export class SoftwarePasskey {
  readonly id = b64(randomBytes(16));
  private readonly key: KeyObject;
  private readonly cose: Uint8Array;
  private counter = 0;
  private userHandle = '';

  constructor() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = pair.privateKey;
    const { x, y } = pair.publicKey.export({ format: 'jwk' });
    const bytes = (value?: string) => new Uint8Array(Buffer.from(value ?? '', 'base64url'));
    this.cose = isoCBOR.encode(new Map<number, number | Uint8Array<ArrayBuffer>>([[1, 2], [3, -7], [-1, 1], [-2, bytes(x)], [-3, bytes(y)]]));
  }

  private authData(faults: Faults, extra: Uint8Array = new Uint8Array(), attested = 0) {
    const flags = 0x01 | (faults.noUserVerification ? 0 : 0x04) | attested;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.counter);
    return Buffer.concat([sha256(faults.rpId ?? LOCAL_SITE.rpId), Buffer.from([flags]), counter, extra]);
  }

  private clientData(type: string, challenge: string, faults: Faults) {
    return JSON.stringify({ type, challenge, origin: faults.origin ?? LOCAL_SITE.origin, crossOrigin: false });
  }

  create(options: { challenge: string; user: { id: string } }, faults: Faults = {}) {
    this.userHandle = options.user.id;
    const id = Buffer.from(this.id, 'base64url');
    const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, this.cose]);
    const authData = new Uint8Array(this.authData(faults, attested, 0x40));
    const attestation = new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(this.clientData('webauthn.create', options.challenge, faults)),
        attestationObject: b64(isoCBOR.encode(attestation as Parameters<typeof isoCBOR.encode>[0])),
        transports: ['internal'],
      },
    };
  }

  get(options: { challenge: string }, faults: Faults = {}) {
    const authenticatorData = this.authData(faults);
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, faults);
    const signature = sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), this.key);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authenticatorData),
        signature: b64(signature),
        userHandle: this.userHandle,
      },
    };
  }
}

export class FakeBrowser {
  readonly jar = new Map<string, string>();

  context(path: string, init: RequestInit = {}, origin = LOCAL_SITE.origin): AccessContext {
    const url = new URL(path, origin);
    const { jar } = this;
    const cookies = {
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
      set: (name: string, value: string) => void jar.set(name, value),
      delete: (name: string) => void jar.delete(name),
    };
    return { url, request: new Request(url, init), cookies } as unknown as AccessContext;
  }

  /** Calls an endpoint the way our own pages do. `origin: null` leaves the header out. */
  async post(route: APIRoute, body: unknown, origin: string | null = LOCAL_SITE.origin) {
    const headers = { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) };
    const context = this.context('/', { method: 'POST', headers, body: JSON.stringify(body) });
    const response = (await route(context as Parameters<APIRoute>[0])) as Response;
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
}

/** A form post from an app's server: no cookies, no Origin. */
export async function postForm(route: APIRoute, fields: Record<string, string>, headers: Record<string, string> = {}) {
  const url = new URL('/oauth', LOCAL_SITE.origin);
  const request = new Request(url, { method: 'POST', body: new URLSearchParams(fields), headers });
  const response = (await route({ request, url } as Parameters<APIRoute>[0])) as Response;
  return { status: response.status, body: await response.json(), headers: response.headers };
}
