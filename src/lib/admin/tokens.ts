import { createHash, randomBytes } from 'node:crypto';

/** 256 random bits, URL-safe. Always 43 characters. */
export const newToken = (): string => randomBytes(32).toString('base64url');

export const isTokenShaped = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** What the database holds. A plain hash is enough because the input is 256 random bits. */
export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
