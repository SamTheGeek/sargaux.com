import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import type { Database } from '../src/db/client';
import * as s from '../src/db/schema';
import { connect } from '../src/db/client';
import { expect, test } from './helpers-db';

const DENIED = '42501';

/** Runs one of the role files for a throwaway login, connects as it, and removes it again. */
async function asRole(owner: Database, file: string, use: (db: Database, role: string, url: string) => Promise<void>) {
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

async function refused(action: PromiseLike<unknown>) {
  const error: unknown = await Promise.resolve(action).then(() => null, (reason: unknown) => reason);
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  expect((cause as pg.DatabaseError | null)?.code).toBe(DENIED);
}

/** Asked as the owner, since a restricted login can't look into every schema. */
async function tablesWith(owner: Database, role: string, privilege: string, check = 'has_table_privilege') {
  const { rows } = await owner.execute<{ name: string }>(
    sql`select relname as name from pg_class where relkind = 'r' and relnamespace in ('public'::regnamespace, 'drizzle'::regnamespace)
        and ${sql.raw(check)}(${role}, oid, ${privilege}) order by relname collate "C"`
  );
  return rows.map((row) => row.name);
}

test('the MCP login can work with the data but never delete, rewrite history or read secrets', async ({ db }) => {
  const [admin] = await db.insert(s.admins).values({ name: 'Robin', webauthnUserId: new Uint8Array([1]) }).returning();
  const [home] = await db.insert(s.households).values({}).returning();

  await asRole(db, 'mcp-role.sql', async (mcp, role) => {
    // Every table is on one of these lists, so a new one can't be forgotten.
    const secret = ['__drizzle_migrations', 'admin_enrollments', 'admin_sessions', 'oauth_clients', 'oauth_grants', 'oauth_tokens', 'passkeys', 'webauthn_challenges'];
    const limited = ['admins', 'audit_log', 'email_drafts', 'email_sends', 'estimate_archive', 'rsvp_submissions'];
    const { rows } = await db.execute<{ name: string }>(sql`select tablename as name from pg_tables where schemaname in ('public', 'drizzle')`);
    const everyday = rows.map((row) => row.name).filter((name) => ![...secret, ...limited].includes(name)).sort();
    expect(await tablesWith(db, role, 'UPDATE'), 'List the new table in scripts/sql/mcp-role.sql, or in this test').toEqual(everyday);
    expect(await tablesWith(db, role, 'INSERT')).toEqual([...everyday, 'audit_log', 'email_drafts', 'rsvp_submissions'].sort());
    expect(await tablesWith(db, role, 'SELECT')).toEqual([...everyday, ...limited.filter((name) => name !== 'admins')].sort());
    for (const never of ['DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) expect(await tablesWith(db, role, never)).toEqual([]);
    // Not even one column of a secret table.
    const partly = await tablesWith(db, role, 'SELECT', 'has_any_column_privilege');
    expect(partly.filter((name) => secret.includes(name))).toEqual([]);

    const [guest] = await mcp.insert(s.guests).values({ householdId: home.id, firstName: 'Ana' }).returning();
    await mcp.update(s.guests).set({ notes: 'Called' });
    await refused(mcp.delete(s.guests));
    await refused(mcp.execute(sql`truncate guests cascade`));

    const [submission] = await mcp
      .insert(s.rsvpSubmissions)
      .values({ wedding: 'france', householdId: home.id, kind: 'reset', channel: 'claude', payload: {} })
      .returning();
    await mcp.update(s.rsvpSubmissions).set({ notes: 'Asked by phone' });
    await refused(mcp.update(s.rsvpSubmissions).set({ message: 'x' }));
    await mcp.insert(s.auditLog).values({
      channel: 'claude', adminId: admin.id, action: 'rsvp.reset', tableName: 'rsvp_submissions', rowKey: submission.id, batchId: randomUUID(),
    });
    await refused(mcp.update(s.auditLog).set({ action: 'x' }));
    await refused(mcp.delete(s.auditLog));

    expect(await mcp.select({ id: s.admins.id, name: s.admins.name }).from(s.admins)).toEqual([{ id: admin.id, name: 'Robin' }]);
    await refused(mcp.select().from(s.admins));

    const draft = { subject: 'Hello', body: 'Text', contentHash: 'h', channel: 'claude' as const, recipientGuestIds: [guest.id] };
    await mcp.insert(s.emailDrafts).values(draft).returning();
    await mcp.update(s.emailDrafts).set({ testedHash: 'h', testedAt: new Date() });
    await refused(mcp.update(s.emailDrafts).set({ approvedHash: 'h' }));
    await refused(mcp.insert(s.emailDrafts).values({ ...draft, approvedHash: 'h' }));
    // Once approved, the text and recipients are fixed for this login.
    await db.update(s.emailDrafts).set({ approvedHash: 'h', approvedAt: new Date() });
    await refused(mcp.update(s.emailDrafts).set({ body: 'Something else' }));
    await refused(mcp.update(s.emailDrafts).set({ recipientGuestIds: [] }));
    await refused(mcp.insert(s.emailSends).values({ draftId: randomUUID(), guestId: guest.id, status: 'pending' }));
  });
});

test('the backup login reads every table and changes none', async ({ db }) => {
  await db.insert(s.households).values({});
  await asRole(db, 'readonly-role.sql', async (reader, role, url) => {
    const { rows } = await db.execute<{ name: string }>(sql`select tablename as name from pg_tables where schemaname in ('public', 'drizzle') order by tablename collate "C"`);
    expect(await tablesWith(db, role, 'SELECT')).toEqual(rows.map((row) => row.name));
    for (const never of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) expect(await tablesWith(db, role, never)).toEqual([]);

    // The one job it has: a dump fails on anything it can't read or lock.
    execFileSync('pg_dump', ['--format=custom', '--file=/dev/null', url], { stdio: 'pipe' });

    // It can switch its session back to read-write, but the grants still say no.
    await reader.execute(sql`set default_transaction_read_only = off`);
    await refused(reader.update(s.households).set({ label: 'x' }));

    // Later migrations are covered without running the file again.
    await db.execute(sql`create table added_later (id int)`);
    try {
      await reader.execute(sql`select * from added_later`);
    } finally {
      await db.execute(sql`drop table added_later`);
    }
  });
});
