/**
 * Migration 0012, which runs on live days before the code that needs it. Each test has a
 * database of its own that stops at 0012, so these keep working after later migrations.
 */
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Pool } from 'pg';
import { connect } from '../src/db/client';
import { expect, onServer, SERVER, test as base } from './helpers-db';

interface Old {
  pool: Pool;
  /** Applies 0012. */
  move(): Promise<void>;
  home(people: Person[]): Promise<{ id: string; people: string[] }>;
  homeRow(id: string): Promise<Record<string, unknown>>;
  guests(home: string): Promise<Record<string, unknown>[]>;
}
interface Person {
  address?: string | null;
  apartment?: string;
  lines?: string[];
  place?: Record<string, unknown>;
  removed?: boolean;
}

const test = base.extend<{ old: Old }>({
  old: async ({}, use) => {
    const name = `sargaux_test_${randomBytes(6).toString('hex')}`;
    const folder = mkdtempSync(join(tmpdir(), 'migrations-'));
    cpSync('./drizzle', folder, { recursive: true });
    const journal = JSON.parse(readFileSync('./drizzle/meta/_journal.json', 'utf8'));
    await onServer(`create database ${name}`);
    const url = new URL(SERVER);
    url.pathname = `/${name}`;
    const { db, pool } = connect(url.href);
    const upTo = async (last: number) => {
      const entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= last);
      writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
      await migrate(db, { migrationsFolder: folder });
    };
    try {
      await upTo(11);
      await use({
        pool,
        move: () => upTo(12),
        async home(people) {
          const { rows: [{ id }] } = await pool.query(`insert into households (label) values ('') returning id`);
          const ids = [];
          for (const person of people) {
            const { rows } = await pool.query(
              `insert into guests (household_id, first_name, mailing_address, apartment, envelope_names, mailing_place, removed_at, updated_at)
               values ($1, 'Ada', $2, $3, $4, $5, $6, '2026-01-01T00:00:00Z') returning id`,
              [id, person.address ?? null, person.apartment ?? null, person.lines ?? [], person.place ?? null, person.removed ? new Date() : null]
            );
            ids.push(rows[0].id);
          }
          return { id, people: ids };
        },
        homeRow: async (id) => (await pool.query('select * from households where id = $1', [id])).rows[0],
        guests: async (home) => (await pool.query('select * from guests where household_id = $1 order by created_at, id', [home])).rows,
      });
    } finally {
      await pool.end();
      await onServer(`drop database if exists ${name} with (force)`);
      rmSync(folder, { recursive: true, force: true });
    }
  },
});

const HOME = '1 Rue Inventée';
const LINES = ['Ada & Bo Quill'];

test('a household gets what its members agree on, and no guest changes', async ({ old }) => {
  const place = { address: HOME, lat: 1 };
  const agree = await old.home([{ address: HOME, apartment: '4', lines: LINES, place }, { address: HOME, apartment: '4', lines: LINES, place }]);
  const partly = await old.home([{}, { address: HOME, lines: LINES, place: { address: 'An older address' } }, { address: ' ' }]);
  const blank = await old.home([{}, {}]);
  const gone = await old.home([{ address: HOME, removed: true }]);
  const moved = await old.home([{ address: HOME }, { address: 'Elsewhere', lines: ['Kit Vale'], removed: true }]);
  const before = (await old.pool.query('select * from guests order by id')).rows;

  await old.move();

  expect(await old.homeRow(agree.id)).toMatchObject({ mailing_address: HOME, apartment: '4', envelope_names: LINES, mailing_place: place });
  expect(await old.homeRow(partly.id)).toMatchObject({ mailing_address: HOME, envelope_names: LINES, mailing_place: null });
  expect(await old.homeRow(blank.id)).toMatchObject({ mailing_address: null, apartment: null, envelope_names: [], mailing_place: null });
  expect(await old.homeRow(gone.id)).toMatchObject({ mailing_address: HOME });
  expect(await old.homeRow(moved.id)).toMatchObject({ mailing_address: HOME, envelope_names: [] });
  expect((await old.pool.query('select * from guests order by id')).rows).toEqual(before);
});

for (const [what, one, other] of [
  ['addresses', { address: HOME }, { address: 'Elsewhere' }],
  ['apartments', { address: HOME, apartment: '4' }, { address: HOME, apartment: '5' }],
  ['envelope lines', { lines: LINES }, { lines: ['Ada Quill'] }],
] as const) {
  test(`two different ${what} stop it, and nothing changes`, async ({ old }) => {
    const torn = await old.home([{ ...one, lines: 'lines' in one ? [...one.lines] : [] }, { ...other, lines: 'lines' in other ? [...other.lines] : [] }]);
    const error = await old.move().catch((reason) => reason);
    const said = `${error.message} ${error.cause?.message ?? ''}`;
    expect(said).toContain(torn.id);
    expect(error.cause?.message ?? error.message).not.toMatch(/Elsewhere|Quill/);
    expect(await old.homeRow(torn.id)).not.toHaveProperty('mailing_address');
  });
}

test('until the old columns go, an edit on either side reaches the other, without touching updated_at', async ({ old }) => {
  const { id, people: [ada] } = await old.home([{ address: HOME, lines: LINES }, {}]);
  await old.move();
  const same = async (wanted: Record<string, unknown>) => {
    expect(await old.homeRow(id)).toMatchObject(wanted);
    for (const guest of await old.guests(id)) expect(guest).toMatchObject({ ...wanted, updated_at: new Date('2026-01-01') });
  };
  await old.pool.query(`update guests set mailing_address = '2 Rue Neuve' where id = $1`, [ada]);
  await same({ mailing_address: '2 Rue Neuve', envelope_names: LINES });
  await old.pool.query(`update households set apartment = '7', envelope_names = '{New,Old}' where id = $1`, [id]);
  await same({ mailing_address: '2 Rue Neuve', apartment: '7', envelope_names: ['New', 'Old'] });
  await old.pool.query(`update guests set mailing_address = null, apartment = null where household_id = $1`, [id]);
  await same({ mailing_address: null, apartment: null });
});

test('until the old columns go, the older code can split and merge without losing an address or a login line', async ({ old }) => {
  const one = await old.home([{ address: HOME, apartment: '4', lines: LINES }, {}]);
  const two = await old.home([{ address: 'Elsewhere', lines: ['Kit Vale'] }]);
  const empty = await old.home([]);
  await old.move();
  const go = (guest: string, home: string) => old.pool.query('update guests set household_id = $1 where id = $2', [home, guest]);

  // Their own columns were blank. The household they leave is what counts.
  await go(one.people[1], empty.id);
  expect(await old.homeRow(empty.id)).toMatchObject({ mailing_address: HOME, apartment: '4', envelope_names: LINES });
  await go(two.people[0], one.id);
  const both = { mailing_address: HOME, apartment: '4', envelope_names: [...LINES, 'Kit Vale'] };
  expect(await old.homeRow(one.id)).toMatchObject(both);
  for (const guest of await old.guests(one.id)) expect(guest).toMatchObject(both);
});

test('until the old columns go, newer code decides for itself what moves', async ({ old }) => {
  const one = await old.home([{ address: HOME, lines: LINES }]);
  const two = await old.home([{ lines: ['Kit Vale'] }]);
  await old.move();
  const client = await old.pool.connect();
  await client.query('begin');
  await client.query(`select set_config('sargaux.moves_addresses', 'on', true)`);
  await client.query('update guests set household_id = $1 where id = $2', [two.id, one.people[0]]);
  await client.query('commit');
  client.release();
  expect(await old.homeRow(two.id)).toMatchObject({ mailing_address: null, envelope_names: ['Kit Vale'] });
  expect(await old.guests(two.id)).toMatchObject([{ mailing_address: null }, { mailing_address: null }]);
});
