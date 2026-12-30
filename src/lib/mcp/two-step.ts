/**
 * Changes with a wide effect take two calls of the same tool. The first changes
 * nothing and returns a preview with a code. The second repeats the input with the
 * code. The code works once, for ten minutes, for the same person in the same app,
 * for the same input, and only if the rows it covers haven't changed.
 *
 * The code, the check and the change share one transaction on the restricted login,
 * so a refused change also leaves the code unspent and nothing half done.
 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import { getDb, runWithDb, type Tx } from '../../db/client';
import { pendingChanges } from '../../db/schema';
import { hashToken, isTokenShaped, newToken } from '../admin/tokens';
import { sameValue } from '../store/changes';
import type { ChangePreview, ChangeResult } from '../store/contract';
import { InvalidChangeError } from '../store/errors';
import { clearSnapshot } from '../store/snapshot-cache';
import { batchRows } from './rows';
import { changed, type ToolContext, type ToolOutput } from './tool';

const CODE_MINUTES = 10;

export interface TwoStep {
  preview(): Promise<Omit<ChangePreview, 'choices'> & { choices?: unknown }>;
  /** Must throw `StaleChangeError` when the fingerprint no longer matches. */
  apply(fingerprint: string): Promise<ChangeResult>;
}

class Rehearsed extends Error {}

/** Does the change for real, reads back what it did, and rolls it all back. */
export async function rehearse(
  fingerprint: (tx: Tx) => Promise<string>,
  work: () => Promise<ChangeResult>,
  showNewContact = false
): Promise<Omit<ChangePreview, 'summary'>> {
  let seen: Omit<ChangePreview, 'summary'> | undefined;
  try {
    await getDb().transaction(async (tx) => {
      const before = await fingerprint(tx);
      const result = await runWithDb(tx, work);
      seen = { rows: await batchRows(tx, result.batchId, showNewContact), warnings: result.warnings, fingerprint: before };
      throw new Rehearsed();
    });
  } catch (error) {
    if (!(error instanceof Rehearsed)) throw error;
  }
  return seen!;
}

export async function twoStep(
  { caller: { actor } }: ToolContext,
  action: string,
  { code, ...input }: { code?: string } & Record<string, unknown>,
  steps: TwoStep
): Promise<ToolOutput> {
  if (code === undefined) {
    const { fingerprint, ...preview } = await steps.preview();
    if (preview.rows.length === 0) return { data: { done: false, ...preview, note: 'Nothing would change, so there is no code.' } };
    const token = newToken();
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000);
    await getDb()
      .insert(pendingChanges)
      .values({ codeHash: hashToken(token), adminId: actor.adminId, channel: actor.channel, action, input, fingerprint, expiresAt });
    return {
      data: {
        done: false,
        ...preview,
        code: token,
        note: `Nothing has changed yet. To apply it, call ${action} again with the same input and this code within ${CODE_MINUTES} minutes.`,
      },
    };
  }

  const wrong = () =>
    new InvalidChangeError('This code is not valid for this change. It may have expired or been used, or the input is different. Leave the code out to get a new preview.');
  if (!isTokenShaped(code)) throw wrong();
  const result = await getDb().transaction(async (tx) => {
    const now = new Date();
    const [pending] = await tx
      .update(pendingChanges)
      .set({ appliedAt: now })
      .where(
        and(
          eq(pendingChanges.codeHash, hashToken(code)),
          eq(pendingChanges.adminId, actor.adminId),
          eq(pendingChanges.channel, actor.channel),
          eq(pendingChanges.action, action),
          isNull(pendingChanges.appliedAt),
          gt(pendingChanges.expiresAt, now)
        )
      )
      .returning();
    if (!pending || !sameValue(pending.input, input)) throw wrong();
    return runWithDb(tx, () => steps.apply(pending.fingerprint));
  });
  // The store cleared the site's copy before this commit, so a page may have reloaded the old one.
  await clearSnapshot();
  return changed(result);
}
