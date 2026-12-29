import { randomUUID } from 'node:crypto';
import type { Executor } from '../../db/client';
import { auditLog } from '../../db/schema';

export type AccessAction =
  | 'access.viewer-added'
  | 'access.viewer-removed'
  | 'access.link-created'
  | 'access.passkey-added'
  | 'access.passkey-revoked'
  | 'access.session-revoked'
  | 'access.app-connected'
  | 'access.app-disconnected';

/**
 * Records who changed access. These rows are for reading only: `undo` must
 * refuse `access.*` batches, or undoing one could bring a revoked passkey back.
 * Never put a token, a hash or a key in `detail`.
 */
export async function logAccess(
  db: Executor,
  entry: {
    action: AccessAction;
    /** Null when the local script did it. */
    adminId: string | null;
    table: 'admins' | 'admin_enrollments' | 'passkeys' | 'admin_sessions' | 'oauth_grants';
    rowKey: string;
    detail?: Record<string, unknown>;
  }
): Promise<void> {
  await db.insert(auditLog).values({
    channel: entry.adminId ? 'admin' : 'script',
    adminId: entry.adminId,
    action: entry.action,
    tableName: entry.table,
    rowKey: entry.rowKey,
    before: {},
    after: entry.detail ?? {},
    batchId: randomUUID(),
  });
}
