/**
 * How long a snapshot may be used, and how a write becomes visible everywhere.
 *
 * Neon's free plan must be allowed to sleep, so page views may not query it.
 * Two copies are kept for up to an hour: one in memory per function instance and
 * one in Netlify Blobs for new instances. The hard part is that a write on one
 * instance can't reach the memory of the others.
 *
 * So Blobs also holds a **version marker**, a random ID replaced after every
 * write. Each read fetches it first (one tiny strongly consistent Blobs read,
 * no database) and uses a copy only if it was made under the same version. A
 * disabled invitation or a new RSVP is therefore seen by the next request on any
 * instance. A timer alone would leave other instances wrong for its whole
 * length, and asking the database for a version would keep it awake.
 *
 * Why it can't keep an old copy: the marker is read *before* the database and
 * replaced *after* the commit. A copy loaded while a write was happening carries
 * the old version and is discarded.
 *
 * When something is down:
 * - Blobs unreadable, or not configured (local work, tests): a copy lives 30
 *   seconds. Netlify's client retries for 25 seconds, far too long for a page, so
 *   this gives up sooner and then leaves Blobs alone for 10 seconds.
 * - The marker can't be replaced: this instance keeps retrying on later reads, and
 *   until then its copies live 30 seconds. Others may be out of date for an hour.
 * - The database is down: a copy of the current version is used however old it
 *   is. No write has happened since, so it is still right.
 *
 * Changes made outside the site, such as by a local script or in the Neon
 * console, need `GET /api/warm`, as before.
 */
import { randomUUID } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { getDb } from '../../db/client';
import { blobStoreName } from '../blob-store-name';
import { loadSnapshot, SnapshotView, type Snapshot } from './snapshot';

const STORE = 'guest-cache';
// Separate from Notion's key, so a rollback never reads this. Raise the number
// when the shape of `Snapshot` changes.
const SNAPSHOT_KEY = 'postgres-snapshot-v3';
const VERSION_KEY = 'postgres-version';
const MAX_AGE_MS = 60 * 60 * 1000;
const UNVERIFIED_MAX_AGE_MS = 30 * 1000;
const READ_LIMIT_MS = 2000;
const WRITE_LIMIT_MS = 5000;
const PAUSE_MS = 10 * 1000;

interface Copy {
  version: string;
  loadedAt: number;
  snapshot: Snapshot;
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : '');
const store = () => getStore({ name: blobStoreName(STORE), consistency: 'strong' });

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Netlify Blobs took longer than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function readBlob(key: string, type: 'text' | 'json'): Promise<unknown> {
  try {
    return await store().get(key, { type: type as 'json' });
  } catch (error) {
    if (errorName(error) !== 'BlobsConsistencyError') throw error;
    // No strong reads here. Ordinary ones catch up within a minute.
    return getStore(blobStoreName(STORE)).get(key, { type: type as 'json' });
  }
}

/** One per function instance. A factory only so tests can stand in for two instances. */
export function createSnapshotCache(load: () => Promise<Snapshot>) {
  let memory: (Copy & { view: SnapshotView }) | null = null;
  let loading: { key: string; promise: Promise<SnapshotView> } | null = null;
  /** Raised by every clear, so a load that began earlier isn't kept. */
  let generation = 0;
  let markerOwed = false;
  let pausedUntil = 0;
  let clearing: Promise<void> = Promise.resolve();

  /** Never throws: the write it follows is already saved. */
  async function replaceMarker(): Promise<void> {
    try {
      // `async` so that a missing configuration, which throws at once, lands in the catch too.
      await within(WRITE_LIMIT_MS, (async () => store().set(VERSION_KEY, randomUUID()))());
      markerOwed = false;
    } catch (error) {
      if (errorName(error) === 'MissingBlobsEnvironmentError') return;
      markerOwed = true;
      pausedUntil = Date.now() + PAUSE_MS;
      console.error('Could not replace the guest cache version; other instances may be out of date:', error);
    }
  }

  /** The current version, or null when it can't be known. */
  async function currentVersion(): Promise<string | null> {
    if (Date.now() < pausedUntil) return null;
    if (markerOwed) await replaceMarker();
    if (markerOwed) return null;
    try {
      return ((await within(READ_LIMIT_MS, readBlob(VERSION_KEY, 'text'))) as string | null) ?? 'first';
    } catch (error) {
      if (errorName(error) !== 'MissingBlobsEnvironmentError') {
        pausedUntil = Date.now() + PAUSE_MS;
        console.warn('Guest cache version unreadable:', error);
      }
      return null;
    }
  }

  async function refresh(version: string | null): Promise<SnapshotView> {
    const startedIn = generation;
    const keep = (copy: Copy): SnapshotView => {
      const view = new SnapshotView(copy.snapshot);
      if (generation === startedIn) memory = { ...copy, view };
      return view;
    };

    let fallback: Copy | null = memory && (version === null || memory.version === version) ? memory : null;
    if (version !== null) {
      const stored = (await within(READ_LIMIT_MS, readBlob(SNAPSHOT_KEY, 'json')).catch(() => null)) as Copy | null;
      if (stored?.version === version) {
        if (Date.now() - stored.loadedAt <= MAX_AGE_MS) return keep(stored);
        fallback ??= stored;
      }
    }

    const loadedAt = Date.now();
    let snapshot: Snapshot;
    try {
      snapshot = await load();
    } catch (error) {
      if (!fallback) throw error;
      console.error('Database unavailable; using the cached guest list:', error);
      return new SnapshotView(fallback.snapshot);
    }
    const copy: Copy = { version: version ?? 'unverified', loadedAt, snapshot };
    if (version !== null) {
      await within(WRITE_LIMIT_MS, store().setJSON(SNAPSHOT_KEY, copy)).catch((error) =>
        console.warn('Guest cache not stored:', error)
      );
    }
    return keep(copy);
  }

  return {
    async get(): Promise<SnapshotView> {
      await clearing;
      const version = await currentVersion();
      if (memory) {
        const age = Date.now() - memory.loadedAt;
        const usable =
          version === null ? age <= UNVERIFIED_MAX_AGE_MS : memory.version === version && age <= MAX_AGE_MS;
        if (usable) return memory.view;
      }
      // Requests that arrive together share one load.
      const key = `${generation}|${version}`;
      if (loading?.key !== key) {
        const promise = refresh(version).finally(() => {
          if (loading?.promise === promise) loading = null;
        });
        loading = { key, promise };
      }
      return loading.promise;
    },

    /** Call after every commit. Resolves once other instances can see it. */
    clear(): Promise<void> {
      generation++;
      memory = null;
      const done = clearing.then(replaceMarker);
      clearing = done;
      return done;
    },
  };
}

const cache = createSnapshotCache(() => loadSnapshot(getDb()));

export const getSnapshot = cache.get;
export const clearSnapshot = cache.clear;
