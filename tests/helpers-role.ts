/** A throwaway login with the rights from one of the files in `scripts/sql/`. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { connect, type Database } from '../src/db/client';

/** Runs one of the role files for a throwaway login, connects as it, and removes it again. */
export async function asRole(owner: Database, file: string, use: (db: Database, role: string, url: string) => Promise<void>) {
  const role = `sargaux_test_role_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  const url = new URL(process.env.DATABASE_URL!);
  const run = () =>
    execFileSync('psql', [url.href, '--no-psqlrc', '-v', `role=${role}`, '-f', `scripts/sql/${file}`], {
      env: { ...process.env, ROLE_PASSWORD: password },
      stdio: 'pipe',
    });
  try {
    run();
    run(); // Safe to repeat.
    const own = new URL(url);
    own.username = role;
    own.password = password;
    const { db, pool } = connect(own.href, 1);
    try {
      await use(db, role, own.href);
    } finally {
      await pool.end();
    }
  } finally {
    // Roles belong to the whole server, not to the test's database.
    await owner.execute(sql.raw(`drop trigger if exists email_drafts_no_self_approval on email_drafts`));
    await owner.execute(sql.raw(`drop owned by ${role}`));
    await owner.execute(sql.raw(`drop role ${role}`));
  }
}
