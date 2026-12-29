#!/usr/bin/env -S npx tsx
/**
 * Copies a full Notion export (`scripts/export-notion.mjs`) into Postgres.
 *
 *   npm run db:import -- <export folder>                     dry run, database on this Mac
 *   npm run db:import -- <export folder> --write             apply it
 *   npm run db:import -- <export folder> --to test --write   sargaux-test on Neon
 *   npm run db:import -- <export folder> --to live --write   the live database
 *
 * Decisions about the data go in `scripts/input/import-corrections.json`, or the
 * file given with --corrections. See `src/lib/import/corrections.ts`.
 *
 * After a rollback to Notion, add `--id-map <notion-id-map.json>` to every import,
 * or rows made on the new site would be added twice. If the database has such rows
 * and they were never copied to Notion, say so with --not-in-notion.
 *
 * A dry run does everything, including the checks, then undoes it. Running it
 * again is safe: see `src/lib/import/apply.ts` for what is never overwritten.
 * If any check against the export fails, nothing is written.
 *
 * The export and the Wedding Docs folder are only read. The report goes to
 * `scripts/output/` (gitignored), because it names guests.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { connect } from '../src/db/client';
import { importInto } from '../src/lib/import/apply';
import { DEFAULT_CORRECTIONS } from '../src/lib/import/corrections';
import { matchFiles, missingPaths, WEDDING_DOCS } from '../src/lib/import/files';
import { exportWithRowIds, readIdMap, withRowIds } from '../src/lib/import/id-map';
import { loadExport } from '../src/lib/import/load';
import { mapExport } from '../src/lib/import/map';
import { buildReport } from '../src/lib/import/report';

const TARGETS = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' } as const;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    write: { type: 'boolean', default: false },
    to: { type: 'string', default: 'local' },
    corrections: { type: 'string' },
    'id-map': { type: 'string' },
    'not-in-notion': { type: 'boolean', default: false },
  },
});
if (positionals.length !== 1) throw new Error('Give one export folder. The other arguments all start with --.');
const target = options.to;
if (!Object.hasOwn(TARGETS, target)) throw new Error('Use --to local, --to test or --to live.');
if (existsSync('.env.local')) process.loadEnvFile('.env.local');

const variable = TARGETS[target as keyof typeof TARGETS];
const url = process.env[variable];
if (!url) throw new Error(`${variable} is not set.`);
if (target === 'local' && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  throw new Error('DATABASE_URL does not point at this Mac. Use --to test or --to live to say which one you mean.');
}

const folder = resolve(positionals[0]);
console.log('Reading the export and matching files in Wedding Docs…');
const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));
const idMap = options['id-map'] === undefined ? undefined : readIdMap(await readJson(options['id-map']));
const original = await loadExport(folder);
const data = idMap ? exportWithRowIds(original, idMap) : original;
if (idMap) {
  const pages = [...idMap.rows.keys(), ...idMap.submissions.keys()];
  const absent = pages.filter((id) => !original.pages[id]).length;
  console.log(`ID map: ${pages.length} pages made by the copy to Notion, ${absent} of them not in this export.`);
  if (pages.length && absent === pages.length) throw new Error('None of the mapped pages are in this export. Was it made before the copy to Notion?');
}
const files = await matchFiles(folder, data.files, WEDDING_DOCS);
const correctionsPath = options.corrections ?? (existsSync(DEFAULT_CORRECTIONS) ? DEFAULT_CORRECTIONS : undefined);
const written = correctionsPath && (await readJson(correctionsPath));
const corrections = written && idMap ? withRowIds(written, idMap) : written;
const mapped = mapExport(data, files, corrections);
console.log(correctionsPath ? `Corrections file: ${mapped.corrected.length} decisions from ${correctionsPath}.` : 'No corrections file.');

const { db, pool } = connect(url, 1);
try {
  const result = await importInto(db, data, mapped, {
    write: options.write, exportName: basename(folder), idMap, notInNotion: options['not-in-notion'],
  });
  const targetName = `${target} (${new URL(url).pathname.slice(1)})`;
  const report = buildReport(data, mapped, result, {
    source: basename(folder),
    target: targetName,
    write: options.write,
    missingPaths: await missingPaths(WEDDING_DOCS, mapped.rows.fileLinks.flatMap((link) => link.path ?? [])),
  });
  await mkdir('scripts/output', { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const path = resolve(`scripts/output/import-report-${target}-${stamp}.md`);
  await writeFile(path, report, { mode: 0o600 });

  console.table(result.changes);
  const failed = result.checks.filter((check) => check.mismatches.length);
  const compared = result.checks.reduce((sum, check) => sum + check.compared, 0);
  console.log(`${compared} comparisons in ${result.checks.length} checks, ${failed.length} failed.`);
  for (const check of failed) console.error(`  ✗ ${check.name}: ${check.mismatches.length} mismatches`);
  console.log(
    `To decide: ${mapped.disagreements.filter((item) => !item.settled).length} RSVP differences, ${result.conflicts.length} rows changed in both places. ` +
      `Files not in Wedding Docs: ${mapped.unmatchedFiles.length}.`
  );
  console.log(result.committed ? `Written to ${targetName}.` : `Nothing written to ${targetName}.`);
  console.log(`Report: ${path}`);
  if (failed.length) process.exitCode = 1;
} finally {
  await pool.end();
}
