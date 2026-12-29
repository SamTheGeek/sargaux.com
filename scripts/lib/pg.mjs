#!/usr/bin/env node
/**
 * Runs a Postgres tool against the database whose address is in a setting,
 * without putting the password in the command, where other programs can see it.
 *
 *   node --env-file=.env.local scripts/lib/pg.mjs NEON_LIVE_DIRECT_URL psql --command 'select 1'
 *
 * `{database}` in an argument becomes the database's name, for tools that insist on one.
 */
import { spawn } from 'node:child_process';

const [setting, command, ...args] = process.argv.slice(2);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (!command) fail('Usage: scripts/lib/pg.mjs <setting> <command> [arguments]');
if (!process.env[setting]) fail(`${setting} is not set.`);

let url;
try {
  url = new URL(process.env[setting]);
} catch {
  // The error itself would print the address.
  fail(`${setting} is not a database address.`);
}
const database = decodeURIComponent(url.pathname.slice(1));
const env = { ...process.env, PGDATABASE: database };
delete env[setting];
if (url.hostname) env.PGHOST = url.hostname;
if (url.port) env.PGPORT = url.port;
if (url.username) env.PGUSER = decodeURIComponent(url.username);
if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
const OPTIONS = { sslmode: 'PGSSLMODE', channel_binding: 'PGCHANNELBINDING', host: 'PGHOST', options: 'PGOPTIONS' };
for (const [key, value] of url.searchParams) {
  if (!OPTIONS[key]) fail(`${setting} has an option this script doesn't know: ${key}.`);
  env[OPTIONS[key]] = value;
}

spawn(command, args.map((arg) => arg.replaceAll('{database}', () => database)), { env, stdio: 'inherit' })
  .on('error', (error) => fail(`Could not run ${command}: ${error.code}`))
  .on('exit', (code) => process.exit(code ?? 1));
