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
    // PKCS#8 with an SSH public key, which is what 1Password gives.
    execFileSync('ssh-keygen', ['-q', '-t', 'rsa', '-b', '2048', '-m', 'PKCS8', '-N', '', '-f', join(folder, name)]);
  }
});
test.afterAll(() => rmSync(folder, { recursive: true, force: true }));

const run = (script: string, args: string[], env: Record<string, string>) => {
  const { status, stdout, stderr } = spawnSync(`scripts/${script}`, args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const publicKey = () => readFileSync(join(folder, 'right.pub'), 'utf8').trim();

test('a backup restores into an empty database with its data and protections, and only with the right key', async ({ db }) => {
  const [home] = await db.insert(s.households).values({ label: 'Invented household' }).returning();
  await db.insert(s.guests).values({ householdId: home.id, firstName: 'Zéphyrine', aka: ['Zeph'] });
  await db.insert(s.auditLog).values({ channel: 'script', action: 'test', tableName: 'guests', rowKey: 'x', batchId: home.id });

  const file = join(folder, 'backup.cms');
  const backup = run('backup-database.sh', [file], { BACKUP_DATABASE_URL: process.env.DATABASE_URL!, BACKUP_PUBLIC_KEY: publicKey() });
  expect(backup.status, backup.output).toBe(0);
  expect(readFileSync(file).includes('Zéphyrine')).toBe(false);

  const name = `sargaux_test_restore_${randomBytes(6).toString('hex')}`;
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  const restore = (source: string, key: string) => run('restore-backup.sh', [source, join(folder, key)], { RESTORE_DATABASE_URL: url.href });
  await db.execute(sql.raw(`create database ${name}`));
  try {
    expect(restore(file, 'wrong')).toMatchObject({ status: 1, output: expect.stringContaining('Could not decrypt') });
    const damaged = readFileSync(file);
    damaged[Math.floor(damaged.length / 2)] ^= 1;
    writeFileSync(`${file}.damaged`, damaged);
    expect(restore(`${file}.damaged`, 'right')).toMatchObject({ status: 1, output: expect.stringContaining('Could not decrypt') });

    // The key comes from 1Password through `op`, which is played here by a stand-in.
    writeFileSync(join(folder, 'op'), `#!/bin/sh\n[ "$1 $2" = "read op://Vault/Backup/private key" ] && sed 's/$/\\r/' "${join(folder, 'right')}"\n`, { mode: 0o755 });
    const restored = run('restore-backup.sh', [file, 'op://Vault/Backup/private key'], {
      RESTORE_DATABASE_URL: url.href,
      PATH: `${folder}:${process.env.PATH}`,
    });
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
    expect(restore(file, 'right')).toMatchObject({ status: 1, output: expect.stringContaining('already has tables') });
  } finally {
    await db.execute(sql.raw(`drop database if exists ${name} with (force)`));
  }
});

test('a failed backup says nothing about the database and leaves no file', async () => {
  const file = join(folder, 'failed.cms');
  const { status, output } = run('backup-database.sh', [file], {
    BACKUP_DATABASE_URL: 'postgresql://some_login:some_password@secret-host.invalid/some_database',
    BACKUP_PUBLIC_KEY: publicKey(),
  });
  expect(status).toBe(1);
  expect(output).not.toMatch(/some_|secret-host/);
  expect(() => readFileSync(file)).toThrow();
});

test('a key that cannot encrypt, such as Ed25519, is refused before the database is read', () => {
  const { status, output } = run('backup-database.sh', [join(folder, 'refused.cms')], {
    BACKUP_DATABASE_URL: 'postgresql://secret-host.invalid/db',
    BACKUP_PUBLIC_KEY: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGludmVudGVk',
  });
  expect(status).toBe(1);
  expect(output).toContain('must start with ssh-rsa');
});
