/**
 * POST /api/admin/records { op, table, id?, values?, updatedAt?, code? }
 *
 * POST /api/admin/records { op: 'update-each', table: 'guests', rows: [{ id, values, updatedAt }] }
 *
 * Adds, edits, removes or restores one row, or edits several guests at once. Edits with a wide effect answer 409
 * `confirm` with a question first; sending the question's `code` back applies them.
 */
import type { APIRoute } from 'astro';
import { actorFor, explained, respondToChange, toQuestion } from '../../../lib/admin/changes';
import { fail, guarded, json, readJson } from '../../../lib/admin/http';
import { previewRecord, type RecordOp } from '../../../lib/admin/record-preview';
import { requireAdmin } from '../../../lib/admin/session';
import { isScreenTable } from '../../../lib/admin/tables';
import type { RowEdit } from '../../../lib/store/contract';
import { StaleChangeError } from '../../../lib/store/errors';
import { recordStore } from '../../../lib/store/records';

const OPS: readonly RecordOp[] = ['create', 'update', 'remove', 'restore'];
/** A planning page may be long. */
const MAX_BYTES = 512 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The guests one button covers, such as a household. Null when anything is missing. */
function readEdits(rows: unknown): RowEdit[] | null {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 50) return null;
  const edits = rows.map((row): RowEdit | null => {
    if (!isObject(row) || typeof row.id !== 'string' || !isObject(row.values) || typeof row.updatedAt !== 'string') return null;
    const expectedUpdatedAt = new Date(row.updatedAt);
    return Number.isNaN(expectedUpdatedAt.getTime()) ? null : { id: row.id, values: row.values, expectedUpdatedAt };
  });
  return edits.every((edit) => edit !== null) ? edits : null;
}

export const POST: APIRoute = guarded(async (context) => {
  const admin = await requireAdmin(context);
  if (admin instanceof Response) return admin;
  const body = await readJson(context.request, MAX_BYTES);
  const { table, id = '', values = {} } = body ?? {};
  if (body?.op === 'update-each') {
    const edits = readEdits(body.rows);
    if (table !== 'guests' || !edits) return fail(400, 'invalid_request');
    return explained(() => respondToChange(context, () => recordStore.updateEach('guests', edits, actorFor(admin)), 'guests'), 'guests');
  }
  const op = OPS.find((known) => known === body?.op);
  if (!op || !isScreenTable(table) || typeof id !== 'string' || !isObject(values)) return fail(400, 'invalid_request');

  // Without it, one person's edit could silently replace the other's.
  const openedAt = typeof body?.updatedAt === 'string' ? new Date(body.updatedAt) : undefined;
  if (op !== 'create' && (!openedAt || Number.isNaN(openedAt.getTime()))) return fail(400, 'invalid_request');

  const actor = actorFor(admin);
  return explained(async () => {
    const preview = await previewRecord(op, table, id, values, openedAt);
    if (preview && body?.code === undefined) return json({ error: 'confirm', question: toQuestion(preview) }, 409);
    if (preview && body?.code !== preview.fingerprint) throw new StaleChangeError();
    return respondToChange(
      context,
      async () => {
        switch (op) {
          case 'create':
            return recordStore.create(table, values, actor);
          case 'update':
            return recordStore.update(table, id, values, actor, openedAt);
          case 'remove':
            return recordStore.remove(table, id, actor);
          case 'restore':
            return recordStore.restore(table, id, actor);
        }
      },
      table
    );
  }, table);
});
