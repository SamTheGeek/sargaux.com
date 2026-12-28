#!/usr/bin/env -S node --permission --allow-fs-read=. --allow-fs-write=./scripts/output
/**
 * Full, read-only export of the "Smargs Wedding" page tree from Notion.
 *
 * Notion's own Export follows database *views*, which can be filtered, and drops
 * the page IDs the site depends on. This reads the API instead, so every row is
 * included, with its ID and its calculated (formula and rollup) values.
 *
 * It walks every page, sub-page, database and row the integration can see and
 * downloads uploaded files. It never writes to Notion.
 *
 * Usage (from the repo root):
 *   ./scripts/export-notion.mjs
 *
 * Output: scripts/output/notion-export-YYYYMMDD-HHMM/ (gitignored: guest PII)
 *   databases/<name>.json   schema plus every row, exactly as Notion returns it
 *   databases/<name>.csv    the same rows, readable in Numbers
 *   pages/<id>.json         page properties and the full block tree
 *   files/<id>/<name>       uploaded files
 *   manifest.json           counts, file sizes and every problem found
 *
 * Not included: comments (the integration can't read them) and private pages.
 *
 * Requires: NOTION_API_KEY in .env.local
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { warnIfUnsandboxed } from './lib/permission-guard.mjs';

warnIfUnsandboxed();

const ROOT_PAGE = '2c604b63-ea27-804c-8fd7-ff08b3d9fc17';
const WORKERS = 6;
// Notion allows about 3 requests a second per key, and the live site shares this
// key: a burst here can make guest logins and RSVPs fail until the limit clears.
const REQUEST_GAP_MS = 400;
const MAX_TRIES = 12;

const envFile = readFileSync(new URL('../.env.local', import.meta.url), 'utf8');
const key = envFile.match(/^NOTION_API_KEY=(.*)$/m)?.[1].trim().replace(/^["']|["']$/g, '');
if (!key) {
  console.error('NOTION_API_KEY is missing from .env.local');
  process.exit(1);
}

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
const out = `scripts/output/notion-export-${stamp}`;
for (const dir of ['databases', 'pages', 'files']) mkdirSync(`${out}/${dir}`, { recursive: true });

const problems = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const save = (path, data) => writeFileSync(`${out}/${path}`, JSON.stringify(data, null, 2));
const text = (parts) => (parts ?? []).map((part) => part.plain_text).join('');
const safeName = (name) => name.replace(/[^\p{L}\p{N}._ -]/gu, '_').trim().slice(0, 120) || 'untitled';

let nextSlot = 0;
async function waitForSlot() {
  const slot = Math.max(Date.now(), nextSlot);
  nextSlot = slot + REQUEST_GAP_MS;
  await sleep(slot - Date.now());
}

async function api(method, path, body) {
  let reason = '';
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    await waitForSlot();
    let res;
    try {
      res = await fetch(`https://api.notion.com/v1/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Notion-Version': '2022-06-28',
        },
        body: body && JSON.stringify(body),
      });
    } catch (error) {
      reason = `no connection: ${error.cause?.code ?? error.message}`;
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      reason = res.status === 429 ? 'Notion rate limit (429)' : `Notion server error (${res.status})`;
      await sleep(1000 * (Number(res.headers.get('retry-after')) || attempt + 1));
      continue;
    }
    const json = await res.json();
    if (!res.ok) throw new Error(json.message ?? `HTTP ${res.status}`);
    return json;
  }
  throw new Error(`gave up after ${MAX_TRIES} tries, last failure: ${reason}`);
}

async function all(method, path, body) {
  const results = [];
  let cursor;
  do {
    const page =
      method === 'POST'
        ? await api('POST', path, { ...body, page_size: 100, start_cursor: cursor })
        : await api('GET', `${path}?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`);
    results.push(...page.results);
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return results;
}

/** Rows cut relations, long text and people off at 25 entries; fetch the rest. */
async function completeProperties(page) {
  for (const prop of Object.values(page.properties ?? {})) {
    const value = prop[prop.type];
    if (!Array.isArray(value) || !['relation', 'rich_text', 'title', 'people'].includes(prop.type)) continue;
    if (!prop.has_more && value.length < 25) continue;
    const items = await all('GET', `pages/${page.id}/properties/${prop.id}`);
    prop[prop.type] = items.map((item) => item[item.type]);
    prop.has_more = false;
  }
}

function plain(prop) {
  const value = prop?.[prop.type];
  if (value === null || value === undefined) return '';
  switch (prop.type) {
    case 'title':
    case 'rich_text':
      return text(value);
    case 'select':
    case 'status':
      return value.name;
    case 'multi_select':
      return value.map((option) => option.name).join(', ');
    case 'date':
      return [value.start, value.end].filter(Boolean).join(' → ');
    case 'relation':
      return value.map((item) => item.id).join(', ');
    case 'people':
      return value.map((person) => person.name ?? person.id).join(', ');
    case 'files':
      return value.map((file) => file.name).join(', ');
    case 'formula':
      return plain(value);
    case 'rollup':
      return value.type === 'array' ? value.array.map(plain).join(', ') : plain(value);
    default:
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
}

const seen = new Set();
const queue = [];
const files = [];
const databases = [];
let pageCount = 0;
let active = 0;

function add(kind, id, extra = {}) {
  if (seen.has(id)) return;
  seen.add(id);
  queue.push({ kind, id, ...extra });
}

function addFile(ownerId, file) {
  const url = file?.type === 'file' ? file.file?.url : undefined;
  if (!url) return;
  files.push({ ownerId, name: file.name || decodeURIComponent(new URL(url).pathname.split('/').pop()), url });
}

async function readBlocks(id, ownerId) {
  const blocks = await all('GET', `blocks/${id}/children`);
  for (const block of blocks) {
    const value = block[block.type] ?? {};
    if (['image', 'file', 'pdf', 'video', 'audio'].includes(block.type)) addFile(ownerId, value);
    if (block.type === 'child_page') add('page', block.id);
    else if (block.type === 'child_database') add('database', block.id, { title: value.title });
    else if (block.has_children) block.children = await readBlocks(block.id, ownerId);
  }
  return blocks;
}

async function readPage({ id, page }) {
  page ??= await api('GET', `pages/${id}`);
  addFile(id, page.cover);
  addFile(id, page.icon);
  for (const prop of Object.values(page.properties ?? {})) {
    if (prop.type === 'files') prop.files.forEach((file) => addFile(id, file));
  }
  save(`pages/${id}.json`, { page, blocks: await readBlocks(id, id) });
  pageCount++;
}

async function readDatabase({ id, title }) {
  const rows = await all('POST', `databases/${id}/query`, {});
  // A linked view returns its source's rows under a different ID.
  const sourceId = rows[0]?.parent?.database_id ?? id;
  if (sourceId !== id) return add('database', sourceId);

  const schema = await api('GET', `databases/${id}`);
  const name = text(schema.title) || title || 'untitled';
  addFile(id, schema.cover);
  for (const row of rows) {
    await completeProperties(row);
    add('page', row.id, { page: row });
  }
  const base = `${safeName(name)} ${id.slice(-6)}`;
  save(`databases/${base}.json`, { schema, rows });
  const columns = Object.keys(schema.properties);
  const cell = (value) => {
    const text = String(value);
    // Guests write some of this. A leading = + - @ would run as a formula in a
    // spreadsheet, so mark it as text. Plain numbers stay numbers; the JSON files
    // always keep the exact original.
    const formula = /^\s*[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text);
    return `"${(formula ? `'${text}` : text).replaceAll('"', '""')}"`;
  };
  const lines = [
    ['Notion ID', ...columns],
    ...rows.map((row) => [row.id, ...columns.map((column) => (row.properties[column] ? plain(row.properties[column]) : ''))]),
  ];
  writeFileSync(`${out}/databases/${base}.csv`, '\uFEFF' + lines.map((line) => line.map(cell).join(',')).join('\n'));
  databases.push({ name, id, rows: rows.length, columns: columns.length });
}

async function worker() {
  for (;;) {
    const job = queue.shift();
    if (!job) {
      if (!active) return;
      await sleep(100);
      continue;
    }
    active++;
    try {
      await (job.kind === 'page' ? readPage(job) : readDatabase(job));
    } catch (error) {
      problems.push({ kind: job.kind, id: job.id, title: job.title, message: error.message });
    }
    active--;
  }
}

/** File links expire after an hour, so ask for a new one if the first fails. */
async function download(file, index) {
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(file.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      const expected = Number(res.headers.get('content-length'));
      if (expected && expected !== data.length) throw new Error(`got ${data.length} of ${expected} bytes`);
      mkdirSync(`${out}/files/${file.ownerId}`, { recursive: true });
      file.path = `files/${file.ownerId}/${index}-${safeName(file.name)}`;
      file.bytes = data.length;
      writeFileSync(`${out}/${file.path}`, data);
      return;
    } catch (caught) {
      error = caught;
      await sleep(1000 * (attempt + 1));
    }
  }
  problems.push({ kind: 'file', id: file.ownerId, title: file.name, message: error.message });
}

console.log('Reading Notion. This takes about 10 minutes…');
const progress = setInterval(() => console.log(`  ${pageCount} pages, ${databases.length} databases so far`), 15_000);
add('page', ROOT_PAGE);
await Promise.all(Array.from({ length: WORKERS }, worker));
clearInterval(progress);

console.log(`Downloading ${files.length} files…`);
const pending = [...files.entries()];
await Promise.all(
  Array.from({ length: WORKERS }, async () => {
    for (let next = pending.shift(); next; next = pending.shift()) await download(next[1], next[0]);
  })
);

databases.sort((a, b) => a.name.localeCompare(b.name));
save('manifest.json', {
  exportedAt: now.toISOString(),
  pages: pageCount,
  databases,
  files: files.map(({ ownerId, name, path, bytes }) => ({ ownerId, name, path, bytes })),
  problems,
});

const megabytes = files.reduce((sum, file) => sum + (file.bytes ?? 0), 0) / 1e6;
console.table(databases.map(({ name, rows }) => ({ name, rows })));
console.log(`${pageCount} pages, ${files.filter((file) => file.path).length} of ${files.length} files (${megabytes.toFixed(1)} MB)`);
for (const problem of problems) console.warn(`⚠️  ${problem.kind} ${problem.title ?? problem.id}: ${problem.message}`);
console.log(`${problems.length ? 'Finished with problems' : 'Finished'}. Saved to ${out}/`);
if (problems.length) process.exitCode = 1;
