/** Stable IDs for rows Notion never had, so a second import finds the first one's rows. */
import { createHash } from 'node:crypto';

export function stableId(...parts: string[]): string {
  const bytes = createHash('sha256').update(`sargaux-import\n${parts.join('\n')}`).digest().subarray(0, 16);
  // Version 8 is the UUID version set aside for custom schemes like this one.
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** JSON with sorted keys, so values can be compared after a trip through Postgres. */
export function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner
  );
}
export const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
