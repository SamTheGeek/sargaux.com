#!/usr/bin/env -S npx tsx
/**
 * Copies guests, RSVPs, events and days changed in Postgres back into Notion,
 * for a rollback. Read docs/rollback-to-notion.md first: RSVPs must be paused.
 *
 *   npx tsx scripts/copy-back-to-notion.ts --from live --since 2027-01-01T18:00:00Z
 *       Shows every change. Writes nothing.
 *   … --write
 *       Applies them. Needs Sam's explicit approval.
 *   … --only-test-guests
 *       Rehearsal: refuses to touch anyone but the 🤖 guests, and leaves events alone.
 *
 *   --from local|test|live   which database to read (default local, like db:migrate)
 *   --map <file>             the ID map (default scripts/output/notion-id-map.json)
 *
 * Reads NOTION_API_KEY, NOTION_GUEST_LIST_DB, NOTION_EVENT_CATALOG_DB and
 * NOTION_RSVP_RESPONSES_DB from .env.local. Postgres is only ever read.
 *
 * The output names guests. Keep it, and scripts/output/, out of commits, PRs and chats.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { connect } from '../src/db/client';
import { applyCopyBack, emptyIdMap, planCopyBack, type IdMap } from './lib/copy-back';
import { notionApi } from './lib/notion-api';

const { values: args } = parseArgs({
  options: {
    since: { type: 'string' },
    from: { type: 'string', default: 'local' },
    map: { type: 'string', default: 'scripts/output/notion-id-map.json' },
    write: { type: 'boolean', default: false },
    'only-test-guests': { type: 'boolean', default: false },
  },
});

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

if (process.env.CI) stop('This prints guest names, and CI logs are public. Run it on a Mac.');
if (!args.since || !/T.*(Z|[+-]\d\d:\d\d)$/.test(args.since) || Number.isNaN(Date.parse(args.since))) {
  stop('--since must be the cutover time with its time zone, such as 2027-01-01T18:00:00Z.');
}
const since = new Date(args.since);
if (since > new Date()) stop('--since is in the future.');

if (existsSync('.env.local')) process.loadEnvFile('.env.local');
function setting(name: string): string {
  return process.env[name] || stop(`${name} is not set in .env.local.`);
}

const DATABASES = { local: 'DATABASE_URL', test: 'NEON_TEST_DIRECT_URL', live: 'NEON_LIVE_DIRECT_URL' };
if (!(args.from in DATABASES)) stop('Use --from local, --from test or --from live.');
const url = setting(DATABASES[args.from as keyof typeof DATABASES]);
if (args.from === 'local' && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  stop('DATABASE_URL does not point at this Mac. Use --from test or --from live to say which one you mean.');
}

const databases = {
  guests: setting('NOTION_GUEST_LIST_DB'),
  events: setting('NOTION_EVENT_CATALOG_DB'),
  responses: setting('NOTION_RSVP_RESPONSES_DB'),
};
const notion = notionApi(setting('NOTION_API_KEY'));

const idMap: IdMap = { ...emptyIdMap(), ...(existsSync(args.map) ? JSON.parse(readFileSync(args.map, 'utf8')) : {}) };
function save(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, JSON.stringify(data, null, 2));
  renameSync(`${file}.new`, file);
}

const { db, pool } = connect(url, 1);
try {
  console.log(`Comparing ${args.from} Postgres with Notion, for changes since ${since.toISOString()}…`);
  const plan = await planCopyBack({ db, notion, databases, since, idMap, onlyTestGuests: args['only-test-guests'] });

  const show = (value: unknown) => (value === '' || value === null ? '(empty)' : JSON.stringify(value));
  for (const change of plan.changes) {
    console.log(`\n${change.action.toUpperCase()} ${change.table}: ${change.label}`);
    for (const { property, before, after } of change.fields) {
      console.log(`  ${property}: ${change.action === 'create' ? '' : `${show(before)} → `}${show(after.value)}`);
    }
  }
  for (const { table, label, pageId } of plan.adopted) console.log(`\nFOUND ${table}: ${label} is already page ${pageId}`);
  for (const warning of plan.warnings) console.warn(`\n⚠️  ${warning}`);
  for (const problem of plan.problems) console.error(`\n❌ ${problem}`);

  const count = (action: string) => plan.changes.filter((change) => change.action === action).length;
  console.log(
    `\n${count('create')} to create, ${count('update')} to update, ${count('trash')} to move to trash, ` +
      `${plan.warnings.length} warnings, ${plan.problems.length} problems.`
  );

  if (plan.problems.length) {
    process.exitCode = 1;
    console.log('Solve the problems before writing.');
  } else if (!args.write) {
    console.log('Dry run: nothing was written. Add --write to apply.');
  } else {
    // Keeps what Notion held before, in case a value has to be put back by hand.
    const report = `scripts/output/copy-back-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    save(report, plan);
    let done = 0;
    await applyCopyBack({
      plan,
      notion,
      databases,
      idMap,
      saveIdMap: (map) => save(args.map, map),
      onChange: () => console.log(`  ${++done} of ${plan.changes.length}`),
    });
    console.log(`Done. Old values are in ${report}, new page IDs in ${args.map}.`);
    console.log('Wait a minute, then run again without --write: it must find nothing left to change.');
  }
} finally {
  await pool.end();
}
