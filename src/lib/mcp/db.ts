/**
 * The MCP server's own database login. Whatever a tool does, this login can't delete,
 * rewrite history, read sign-in secrets or approve an email: see scripts/sql/mcp-role.sql.
 *
 * `databaseUrl` gives preview deploys their own setting and throws when it is missing.
 * There is no fallback to `DATABASE_URL`, not even locally, and a login that can do
 * more than it should is refused. Otherwise a wrong setting would go unnoticed.
 */
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { connect, runWithDb, type Database } from '../../db/client';
import { databaseUrl } from '../../db/database-url';

let open: { url: string; db: Database; pool: pg.Pool; checked: Promise<void> } | undefined;

async function requireRestricted(db: Database): Promise<void> {
  const { rows } = await db.execute<{ too_much: boolean }>(sql`
    select has_table_privilege('guests', 'delete')
        or has_table_privilege('audit_log', 'update')
        or has_any_column_privilege('passkeys', 'select')
        or has_any_column_privilege('oauth_tokens', 'select')
        or has_column_privilege('email_drafts', 'approved_hash', 'update')
        or has_table_privilege('email_sends', 'insert') as too_much`);
  if (rows[0].too_much) throw new Error('DATABASE_URL_MCP is not the restricted login. Create it with scripts/sql/mcp-role.sql.');
}

/** Runs a tool with every `getDb()` inside it on the restricted login. */
export async function withMcpDb<T>(work: () => Promise<T>): Promise<T> {
  const url = databaseUrl('DATABASE_URL_MCP');
  if (open?.url !== url) {
    if (open) await closeMcpDb();
    const { db, pool } = connect(url);
    open = { url, db, pool, checked: requireRestricted(db) };
  }
  const { db, checked } = open;
  try {
    await checked;
  } catch (error) {
    // The database may only have been asleep. Check again next time.
    await closeMcpDb();
    throw error;
  }
  return runWithDb(db, work);
}

export async function closeMcpDb(): Promise<void> {
  const closing = open;
  open = undefined;
  await closing?.pool.end();
}
