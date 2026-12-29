/**
 * The MCP server's own database logins, one for each kind of person:
 *
 * - Sam and Margaux: can't delete, rewrite history, read sign-in secrets or approve
 *   an email, whatever a tool does. See scripts/sql/mcp-role.sql.
 * - Viewers, such as our parents: can read the `viewer_…` views and nothing else.
 *   See scripts/sql/viewer-role.sql.
 *
 * `databaseUrl` throws when this deploy has no address for one.
 * There is no fallback to `DATABASE_URL`, nor from one login to the other, not even
 * locally, and a login that can do more than it should is refused. Otherwise a wrong
 * setting would go unnoticed.
 */
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { connect, runWithDb, type Database } from '../../db/client';
import { databaseUrl } from '../../db/database-url';
import type { PersonSession } from '../store/contract';

type Role = PersonSession['role'];

const LOGINS = {
  owner: {
    setting: 'DATABASE_URL_MCP',
    file: 'mcp-role.sql',
    tooMuch: sql`
      select has_table_privilege('guests', 'delete')
          or has_table_privilege('audit_log', 'update')
          or has_any_column_privilege('passkeys', 'select')
          or has_any_column_privilege('oauth_tokens', 'select')
          or has_column_privilege('email_drafts', 'approved_hash', 'update')
          or has_table_privilege('email_sends', 'insert') as too_much`,
  },
  viewer: {
    setting: 'DATABASE_URL_VIEWER',
    file: 'viewer-role.sql',
    // Any right at all, on anything but the views.
    tooMuch: sql`
      select exists (
        select from pg_class
        where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm')
          and (has_any_column_privilege(oid, 'insert, update')
            or has_table_privilege(oid, 'delete, truncate')
            or (left(relname, 7) <> 'viewer_' and has_any_column_privilege(oid, 'select')))
      ) as too_much`,
  },
} as const;

interface Open {
  url: string;
  db: Database;
  pool: pg.Pool;
  checked: Promise<void>;
}
const open = new Map<Role, Open>();

async function requireRestricted(db: Database, role: Role): Promise<void> {
  const { setting, file, tooMuch } = LOGINS[role];
  const { rows } = await db.execute<{ too_much: boolean }>(tooMuch);
  if (rows[0].too_much) throw new Error(`${setting} is not the restricted login. Create it with scripts/sql/${file}.`);
}

/** Runs a tool with every `getDb()` inside it on the caller's restricted login. */
export async function withMcpDb<T>(role: Role, work: () => Promise<T>): Promise<T> {
  const url = databaseUrl(LOGINS[role].setting);
  let current = open.get(role);
  if (current?.url !== url) {
    if (current) await close(role);
    const { db, pool } = connect(url);
    current = { url, db, pool, checked: requireRestricted(db, role) };
    open.set(role, current);
  }
  const { db, checked } = current;
  try {
    await checked;
  } catch (error) {
    // The database may only have been asleep. Check again next time.
    await close(role);
    throw error;
  }
  return runWithDb(db, work);
}

async function close(role: Role): Promise<void> {
  const closing = open.get(role);
  open.delete(role);
  await closing?.pool.end();
}

export async function closeMcpDb(): Promise<void> {
  await Promise.all([close('owner'), close('viewer')]);
}
