/** The guest cache against a local Netlify Blobs server: two caches stand in for two function instances. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getStore, setEnvironmentContext } from '@netlify/blobs';
import { BlobsServer } from '@netlify/blobs/server';
import { expect, test } from '@playwright/test';
import { blobStoreName } from '../src/lib/blob-store-name';
import type { Snapshot } from '../src/lib/store/snapshot';
import { createSnapshotCache } from '../src/lib/store/snapshot-cache';

test.describe.configure({ mode: 'serial' });

let server: BlobsServer;
let directory: string;

const start = async () => {
  directory = mkdtempSync(join(tmpdir(), 'blobs-'));
  server = new BlobsServer({ directory, token: 'local', logger: () => {} });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  setEnvironmentContext({ siteID: 'local', token: 'local', edgeURL: url, uncachedEdgeURL: url });
};
const stop = async () => {
  await server.stop();
  rmSync(directory, { recursive: true, force: true });
};
test.beforeEach(start);
test.afterEach(async () => {
  await stop().catch(() => {});
  delete process.env.NETLIFY_BLOBS_CONTEXT;
});

/** A "database" holding one number, that counts how often it is woken. */
function database() {
  const state = { value: 1, reads: 0, down: false, during: async () => {} };
  const load = async (): Promise<Snapshot> => {
    state.reads++;
    if (state.down) throw new Error('asleep');
    const snapshot = { guests: [], events: [{ id: String(state.value) }], answers: [], submissions: [] } as unknown as Snapshot;
    await state.during();
    return snapshot;
  };
  return { state, load };
}
const read = async (cache: ReturnType<typeof createSnapshotCache>) => Number((await cache.get()).data.events[0].id);

test('one instance loads, the others reuse it, and a write is seen everywhere at once', async () => {
  const { state, load } = database();
  const [here, there] = [createSnapshotCache(load), createSnapshotCache(load)];
  expect(await Promise.all([read(here), read(here), read(here)])).toEqual([1, 1, 1]);
  expect([await read(there), await read(here), state.reads]).toEqual([1, 1, 1]);

  state.value = 2;
  expect(await read(there)).toBe(1);
  await here.clear();
  expect([await read(there), await read(here), state.reads]).toEqual([2, 2, 2]);
});

test('a copy loaded while a write was happening is not kept', async () => {
  const { state, load } = database();
  const [here, there] = [createSnapshotCache(load), createSnapshotCache(load)];
  state.during = async () => {
    state.during = async () => {};
    state.value = 2;
    await there.clear();
  };
  await read(here);
  expect([await read(here), await read(there)]).toEqual([2, 2]);
});

test('with the database down, a copy of the current version still serves', async () => {
  const { state, load } = database();
  const cache = createSnapshotCache(load);
  await read(cache);
  state.down = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60 * 60 * 1000;
  try {
    expect([await read(cache), await read(createSnapshotCache(load))]).toEqual([1, 1]);
    // After a write the old copy is wrong, so failing is better than serving it.
    await cache.clear();
    await expect(cache.get()).rejects.toThrow('asleep');
  } finally {
    Date.now = realNow;
  }
});

test('with Blobs down, memory is trusted briefly and a write here is still seen here', async () => {
  const { state, load } = database();
  const cache = createSnapshotCache(load);
  await read(cache);
  await stop();
  expect([await read(cache), state.reads]).toEqual([1, 1]);
  state.value = 2;
  await cache.clear();
  expect(await read(cache)).toBe(2);
});

test('previews and unknown contexts never share a store with production', async () => {
  const globals = globalThis as { Netlify?: unknown };
  const names = ['production', 'deploy-preview', 'branch-deploy', undefined].map((context) => {
    globals.Netlify = context && { context: { deploy: { context } } };
    return ['guest-cache', 'ics'].map(blobStoreName);
  });
  delete globals.Netlify;
  expect(names[0]).toEqual(['guest-cache', 'ics']);
  for (const other of names.slice(1)) expect(other).toEqual(['guest-cache-preview', 'ics-preview']);

  await read(createSnapshotCache(database().load));
  expect((await getStore('guest-cache').list()).blobs).toEqual([]);
  expect((await getStore('guest-cache-preview').list()).blobs.map((blob) => blob.key)).toEqual(['postgres-snapshot-v4']);
});
