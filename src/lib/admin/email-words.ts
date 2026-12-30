/**
 * New words for the automatic emails, suggested by Claude or ChatGPT. An email can't
 * be taken back, so nothing changes until Sam or Margaux approves the exact words with
 * a passkey, under Email in /admin. The store refuses an assistant any other way in.
 *
 * A suggestion waits in `pending_changes`, as the previews of other changes do. Its
 * code is thrown away, so only the approval here can use it.
 */
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { getDb, runWithDb, type Executor } from '../../db/client';
import { admins, pendingChanges } from '../../db/schema';
import { withSaved } from '../../content/site-text';
import { hash } from '../store/changes';
import type { Actor, AdminSession, ChangeResult } from '../store/contract';
import { InvalidChangeError, StaleChangeError } from '../store/errors';
import { lockAssistantEdits, savedText } from '../store/outside-links';
import { recordStore } from '../store/records';
import { settleText } from '../store/site-text';
import { clearSnapshot } from '../store/snapshot-cache';
import { actorFor } from './changes';
import { loadText, type SiteText } from './texts';
import { hashToken, newToken } from './tokens';

const ACTION = 'email_words';
const DAYS = 7;

/** What the assistant asked for, in the columns of `site_text`. */
type Values = Partial<Pick<SiteText, 'en' | 'fr' | 'frenchStatus'>>;
type Waiting = typeof pendingChanges.$inferSelect;

export const wordsOf = ({ key, en, fr, frenchStatus }: SiteText) => ({ key, en, fr, frenchStatus });
/** Changes with every edit, so a later one is noticed. */
export const textFingerprint = (text: SiteText) => hash([wordsOf(text), text.updatedAt.toISOString()]);

const waiting = () => and(eq(pendingChanges.action, ACTION), isNull(pendingChanges.appliedAt), gt(pendingChanges.expiresAt, new Date()));

/** Keeps a suggestion for a week, in place of any earlier one for the same text. */
export async function suggestWords(text: SiteText, values: Values, actor: Actor): Promise<{ id: string }> {
  const id = hashToken(newToken());
  await getDb().transaction(async (tx) => {
    const now = new Date();
    await tx.update(pendingChanges).set({ expiresAt: now }).where(and(waiting(), sql`${pendingChanges.input}->>'key' = ${text.key}`));
    await tx.insert(pendingChanges).values({
      codeHash: id,
      adminId: actor.adminId!,
      channel: actor.channel,
      action: ACTION,
      input: { key: text.key, values },
      fingerprint: textFingerprint(text),
      expiresAt: new Date(now.getTime() + DAYS * 24 * 60 * 60_000),
    });
  });
  return { id };
}

async function read(row: Waiting) {
  const { key, values } = row.input as { key: string; values: Values };
  const text = await loadText(key);
  if (!text) return null;
  const stale = textFingerprint(text) !== row.fingerprint;
  const next = { ...text, ...(stale ? values : settleText(wordsOf(text), values)) } as SiteText;
  const { key: _, ...words } = wordsOf(next);
  /** The site's saved text as it would be with the suggestion in it. */
  const saved = { ...(await savedText(getDb())), [key]: words };
  return {
    id: row.codeHash,
    channel: row.channel,
    createdAt: row.createdAt,
    text,
    values,
    next,
    saved,
    /** Somebody edited the text since, so the suggestion no longer fits. */
    stale,
    /**
     * What the passkey signs: these words, in place of those, and the emails they
     * make. Without the emails, a deadline the words mention could change unseen.
     */
    subject: `email-words:${row.codeHash}:${hash([row.input, row.fingerprint, withSaved(saved).emails])}`,
  };
}
export type Suggestion = NonNullable<Awaited<ReturnType<typeof read>>>;

export async function listSuggestions() {
  const rows = await getDb()
    .select({ row: pendingChanges, by: admins.name })
    .from(pendingChanges)
    .innerJoin(admins, eq(admins.id, pendingChanges.adminId))
    .where(waiting())
    .orderBy(desc(pendingChanges.createdAt));
  const all = await Promise.all(rows.map(async ({ row, by }) => ({ by, suggestion: await read(row) })));
  return all.flatMap(({ by, suggestion }) => (suggestion ? [{ by, ...suggestion }] : []));
}

async function find(db: Executor, id: unknown, lock = false): Promise<Suggestion | null> {
  if (typeof id !== 'string') return null;
  const query = db.select().from(pendingChanges).where(and(waiting(), eq(pendingChanges.codeHash, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row ? read(row) : null;
}
export const loadSuggestion = (id: unknown) => find(getDb(), id);

/** Call only after `verifyConfirm` accepted `subject`. */
export async function approveWords(id: string, subject: string, admin: AdminSession): Promise<ChangeResult> {
  const result = await getDb().transaction((tx) =>
    runWithDb(tx, async () => {
      await lockAssistantEdits(tx);
      const suggestion = await find(tx, id, true);
      if (!suggestion || suggestion.stale || suggestion.subject !== subject) throw new StaleChangeError();
      await tx.update(pendingChanges).set({ appliedAt: new Date() }).where(eq(pendingChanges.codeHash, id));
      return recordStore.update('siteText', suggestion.text.key, suggestion.values, actorFor(admin), suggestion.text.updatedAt);
    })
  );
  // The store cleared the site's copy before this commit, so a page may have reloaded the old one.
  await clearSnapshot();
  return result;
}

export async function discardWords(id: string): Promise<void> {
  const gone = await getDb()
    .update(pendingChanges)
    .set({ expiresAt: new Date() })
    .where(and(waiting(), eq(pendingChanges.codeHash, id)))
    .returning({ id: pendingChanges.codeHash });
  if (gone.length === 0) throw new InvalidChangeError('This suggestion is no longer waiting.');
}
