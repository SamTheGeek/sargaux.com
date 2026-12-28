import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { connect } from '../src/db/client';
import * as s from '../src/db/schema';
import { expect, test } from './helpers-db';

let folder: string;
test.beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'sargaux-backup-'));
  for (const name of ['right', 'wrong']) {
    execFileSync('bash', ['-c', `source scripts/lib/openssl.sh && "$OPENSSL" req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=test -keyout "$1/$2.key" -out "$1/$2.pem"`, 'bash', folder, name], { stdio: 'pipe' });
  }
});
test.afterAll(() => rmSync(folder, { recursive: true, force: true }));

const run = (script: string, args: string[], env: Record<string, string>) => {
  const { status, stdout, stderr } = spawnSync(`scripts/${script}`, args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const certificate = () => readFileSync(join(folder, 'right.pem'), 'utf8');

test('a backup restores into an empty database with its data and protections, and only with the right key', async ({ db }) => {
  const [home] = await db.insert(s.households).values({ label: 'Invented household' }).returning();
  await db.insert(s.guests).values({ householdId: home.id, firstName: 'Zéphyrine', aka: ['Zeph'] });
  await db.insert(s.auditLog).values({ channel: 'script', action: 'test', tableName: 'guests', rowKey: 'x', batchId: home.id });

  const file = join(folder, 'backup.cms');
  const backup = run('backup-database.sh', [file], { BACKUP_DATABASE_URL: process.env.DATABASE_URL!, BACKUP_CERTIFICATE: certificate() });
  expect(backup.status, backup.output).toBe(0);
  expect(readFileSync(file).includes('Zéphyrine')).toBe(false);

  const name = `sargaux_test_restore_${randomBytes(6).toString('hex')}`;
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  const restore = (source: string, key: string) => run('restore-backup.sh', [source, join(folder, key)], { RESTORE_DATABASE_URL: url.href });
  await db.execute(sql.raw(`create database ${name}`));
  try {
    expect(restore(file, 'wrong.key')).toMatchObject({ status: 1, output: expect.stringContaining('Could not decrypt') });
    const damaged = readFileSync(file);
    damaged[Math.floor(damaged.length / 2)] ^= 1;
    writeFileSync(`${file}.damaged`, damaged);
    expect(restore(`${file}.damaged`, 'right.key')).toMatchObject({ status: 1, output: expect.stringContaining('Could not decrypt') });

    const restored = restore(file, 'right.key');
    expect(restored.status, restored.output).toBe(0);
    expect(restored.output).toMatch(/guests +1\n/);

    const { db: copy, pool } = connect(url.href, 1);
    try {
      expect(await copy.select().from(s.guests)).toEqual(await db.select().from(s.guests));
      await expect(copy.delete(s.auditLog)).rejects.toThrow();
      const applied = sql`select hash from drizzle.__drizzle_migrations order by id`;
      expect((await copy.execute(applied)).rows).toEqual((await db.execute(applied)).rows);
    } finally {
      await pool.end();
    }
    expect(restore(file, 'right.key')).toMatchObject({ status: 1, output: expect.stringContaining('already has tables') });
  } finally {
    await db.execute(sql.raw(`drop database if exists ${name} with (force)`));
  }
});

test('a failed backup says nothing about the database and leaves no file', async () => {
  const file = join(folder, 'failed.cms');
  const { status, output } = run('backup-database.sh', [file], {
    BACKUP_DATABASE_URL: 'postgresql://some_login:some_password@secret-host.invalid/some_database',
    BACKUP_CERTIFICATE: certificate(),
  });
  expect(status).toBe(1);
  expect(output).not.toMatch(/some_|secret-host/);
  expect(() => readFileSync(file)).toThrow();
});
