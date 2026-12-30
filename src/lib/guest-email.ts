/**
 * Emails to guests, written with help from an AI and sent only by a person.
 *
 *   draft → test to Sam and Margaux → passkey approval on /admin/email/{id} → send
 *
 * Drafting and testing run on the MCP server's restricted login, which can write
 * `content_hash` and `tested_hash` but not approve or send. So approving and sending
 * never believe a stored hash: they work it out again from the text and the people.
 *
 * `email_sends` gets each person's row just before their email leaves. A row that is
 * still `pending` means "maybe sent", and is never tried again. Email can't be undone.
 */
import { and, asc, count, desc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { getDb, type Executor } from '../db/client';
import { admins, auditLog, emailDrafts, emailSends, guests } from '../db/schema';
import { EmailError, withRecipient, type EmailPayload } from './email';
import { reminderGeneral } from './email-templates';
import type { Lang } from '../content/strings';
import { getDefaultLocale } from './locale-routing';
import { normalize } from './normalize';
import { hash, isUuid, type GuestRow } from './store/changes';
import type { Actor, AdminSession, Wedding } from './store/contract';
import { InvalidChangeError, StaleChangeError } from './store/errors';
import { emailEnabled } from './store/flags';
import { fullName, isInvitedNow } from './store/snapshot';
import { isTestGuest } from './test-guests';

/** `sendEmail`, or a stand-in. Tests never use the real one. */
export type Sender = (payload: EmailPayload, options: { idempotencyKey?: string }) => Promise<string | null>;
type Draft = typeof emailDrafts.$inferSelect;

export const MAX_RECIPIENTS = 400;
const MAX_SUBJECT = 200;
const MAX_BODY = 20_000;
/** After this, carrying on with an unfinished send needs the passkey again. */
const APPROVAL_MS = 60 * 60 * 1000;
/** Resend allows two a second. */
const GAP_MS = 600;
/** One call sends for this long, then the page calls again: a function can't run for minutes. */
const CALL_MS = 7000;

export interface Recipient {
  id: string;
  name: string;
  /** Null = nothing can be sent. Recorded as `no-email`. */
  email: string | null;
  /** The language the site greets them in, by country. */
  siteLanguage: Lang;
}

export interface Recipients {
  included: Recipient[];
  leftOut: { id: string; name: string; reason: string }[];
}

/** Characters that show as nothing, or make text read differently than it is. */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2800]/u;
/** One emoji, whose colour and joining marks are the only invisible characters allowed. */
const EMOJI = /\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*|[0-9#*]\uFE0F\u20E3/gu;
const hidesText = (text: string): boolean => HIDDEN.test(text.replace(EMOJI, '😀'));

function checkText(subject: string, body: string) {
  const text = { subject: subject.trim(), body: body.replaceAll('\r\n', '\n').trim() };
  if (!text.subject || !text.body) throw new InvalidChangeError('An email needs a subject and a body.');
  if (text.subject.length > MAX_SUBJECT || text.body.length > MAX_BODY) throw new InvalidChangeError('This email is too long.');
  if (/\n/.test(text.subject) || hidesText(text.subject) || hidesText(text.body)) {
    throw new InvalidChangeError('The email contains tabs, line breaks in the subject, or invisible characters. Remove them.');
  }
  return text;
}

const uniqueSorted = (ids: string[]) => [...new Set(ids.map((id) => id.toLowerCase()))].sort();

/** The words, their language, the people and the wedding they must be invited to. Changing either means a new test and a new approval. */
export const contentHash = ({ wedding, language, subject, body, recipientGuestIds }: Pick<Draft, 'wedding' | 'language' | 'subject' | 'body' | 'recipientGuestIds'>) =>
  hash(['guest-email', wedding, language, subject, body, uniqueSorted(recipientGuestIds)]);

function whyNot(row: GuestRow | undefined, wedding: Wedding): string | null {
  if (!row || row.removedAt) return 'not on the guest list';
  const name = fullName(row);
  if (row.isTest || isTestGuest({ name, normalizedName: normalize(name) })) return 'test guest';
  if (row.isStaff) return 'working the wedding, not a guest';
  if (!isInvitedNow(row, wedding)) return `no current ${wedding === 'nyc' ? 'NYC' : 'France'} invitation`;
  if (hidesText(name) || hidesText(row.email ?? '')) return 'name or address contains invisible characters';
  return null;
}

/** Who would get it right now. Run again before every send: people are disabled and renamed. */
export async function resolveRecipients(db: Executor, ids: string[], wedding: Wedding): Promise<Recipients> {
  const wanted = uniqueSorted(ids);
  const rows = wanted.length ? await db.select().from(guests).where(inArray(guests.id, wanted)).orderBy(asc(guests.id)) : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const result: Recipients = { included: [], leftOut: [] };
  for (const id of wanted) {
    const row = byId.get(id);
    const reason = whyNot(row, wedding);
    if (reason) result.leftOut.push({ id, name: row ? fullName(row) : 'Unknown', reason });
    else {
      result.included.push({
        id,
        name: fullName(row!),
        email: row!.email?.trim() || null,
        siteLanguage: getDefaultLocale(row!.country),
      });
    }
  }
  return result;
}

const compose = (draft: Pick<Draft, 'language' | 'subject' | 'body'>, to: { name: string; email: string }): EmailPayload =>
  withRecipient(to, reminderGeneral({ guestName: to.name, subject: draft.subject, body: draft.body, lang: draft.language }));

async function requireDraft(db: Executor, id: string, lock = false): Promise<Draft> {
  const query = db.select().from(emailDrafts).where(and(eq(emailDrafts.id, id), isNull(emailDrafts.removedAt)));
  const [draft] = isUuid(id) ? await (lock ? query.for('update') : query) : [];
  if (!draft) throw new InvalidChangeError('That email draft does not exist.');
  return draft;
}

function requireEmailOn() {
  if (!emailEnabled()) throw new InvalidChangeError('Email is turned off on this site, so nothing was sent.');
}

/** For History. `undo` refuses these: an email can't be taken back. */
async function log(db: Executor, actor: Actor, action: string, draftId: string, after: Record<string, unknown>) {
  await db.insert(auditLog).values({
    channel: actor.channel,
    adminId: actor.adminId ?? null,
    action,
    tableName: 'email_drafts',
    rowKey: draftId,
    before: {},
    after,
    batchId: randomUUID(),
  });
}

// ── Drafting and testing: the MCP login ─────────────────────────────────────

export async function saveDraft(
  input: { draftId?: string; subject: string; body: string; guestIds: string[]; wedding: Wedding; language: Lang },
  actor: Actor
) {
  const text = checkText(input.subject, input.body);
  if (input.guestIds.length > MAX_RECIPIENTS) throw new InvalidChangeError(`At most ${MAX_RECIPIENTS} people per email.`);
  return getDb().transaction(async (tx) => {
    const recipients = await resolveRecipients(tx, input.guestIds, input.wedding);
    if (recipients.included.length === 0) throw new InvalidChangeError('Nobody chosen can be emailed.');
    const content = { ...text, wedding: input.wedding, language: input.language, recipientGuestIds: recipients.included.map((guest) => guest.id) };
    const values = { ...content, contentHash: contentHash(content) };
    let id = input.draftId;
    if (id) {
      const draft = await requireDraft(tx, id, true);
      if (draft.approvedAt || draft.sendStartedAt) {
        throw new InvalidChangeError('This email is already approved, so it can no longer be edited. Make a new draft.');
      }
      await tx.update(emailDrafts).set(values).where(eq(emailDrafts.id, id));
    } else {
      const [draft] = await tx
        .insert(emailDrafts)
        .values({ ...values, createdByAdminId: actor.adminId, channel: actor.channel })
        .returning({ id: emailDrafts.id });
      id = draft.id;
    }
    await log(tx, actor, 'email.draft', id, { subject: text.subject, recipients: recipients.included.length });
    return { draftId: id, ...recipients };
  });
}

/** Emails Sam and Margaux, at the addresses on their own guest rows, and nobody else. Says who. */
export async function mailOwners(build: (to: { name: string; email: string }) => EmailPayload, send: Sender): Promise<string[]> {
  requireEmailOn();
  const people = await getDb()
    .select({ admin: admins.name, firstName: guests.firstName, lastName: guests.lastName, invitationTitle: guests.invitationTitle, email: guests.email })
    .from(admins)
    .leftJoin(guests, and(eq(guests.id, admins.guestId), isNull(guests.removedAt)))
    // Never the parents: they are in `admins` too, with an address of their own.
    .where(and(eq(admins.role, 'owner'), isNull(admins.disabledAt)))
    .orderBy(asc(admins.name));
  const missing = people.filter((person) => !person.email?.trim()).map((person) => person.admin);
  if (people.length === 0 || missing.length > 0) {
    throw new InvalidChangeError(`No email address on file for ${missing.join(' and ') || 'Sam and Margaux'}, so the test can't be sent.`);
  }
  let first = true;
  for (const person of people) {
    if (!first) await pause(GAP_MS);
    first = false;
    const name = fullName({ firstName: person.firstName!, lastName: person.lastName!, invitationTitle: person.invitationTitle! });
    try {
      await send(build({ name, email: person.email!.trim() }), {});
    } catch (error) {
      console.error('Test email failed:', error instanceof EmailError ? error.status : 'no answer');
      throw new InvalidChangeError(`The test to ${person.admin} could not be sent. Try again in a minute.`);
    }
  }
  return people.map((person) => person.admin);
}

/** Sends the exact email to Sam and Margaux. */
export async function sendTest(draftId: string, actor: Actor, send: Sender): Promise<{ sentTo: string[] }> {
  requireEmailOn();
  const db = getDb();
  const draft = await requireDraft(db, draftId);
  if (draft.approvedAt) throw new InvalidChangeError('This email is already approved.');
  const text = checkText(draft.subject, draft.body);
  const sentTo = await mailOwners((to) => compose({ ...text, language: draft.language }, to), send);
  // Only counts for the words and people that were tested, even if the draft changed meanwhile.
  await db.update(emailDrafts).set({ testedHash: contentHash(draft), testedAt: new Date() }).where(eq(emailDrafts.id, draft.id));
  await log(db, actor, 'email.test', draft.id, { subject: text.subject });
  return { sentTo };
}

export type DraftStage = 'needs a test' | 'ready to approve' | 'approved' | 'sending' | 'sent';

function stageOf(draft: Draft): DraftStage {
  if (draft.sendFinishedAt) return 'sent';
  if (draft.sendStartedAt) return 'sending';
  if (draft.approvedAt) return 'approved';
  return draft.testedHash === contentHash(draft) ? 'ready to approve' : 'needs a test';
}

export async function listDrafts() {
  const db = getDb();
  const drafts = await db.select().from(emailDrafts).where(isNull(emailDrafts.removedAt)).orderBy(desc(emailDrafts.createdAt)).limit(50);
  const sent = await db.select({ draftId: emailSends.draftId, total: count() }).from(emailSends).where(eq(emailSends.status, 'sent')).groupBy(emailSends.draftId);
  const totals = new Map(sent.map((row) => [row.draftId, row.total]));
  return drafts.map((draft) => ({
    id: draft.id,
    subject: draft.subject,
    body: draft.body,
    wedding: draft.wedding,
    language: draft.language,
    stage: stageOf(draft),
    recipients: draft.recipientGuestIds.length,
    sent: totals.get(draft.id) ?? 0,
    createdAt: draft.createdAt,
  }));
}

// ── Approving and sending: the site's own login, after a passkey ────────────

/** Everything the approval page shows, read together, and what approving it means. */
async function review(db: Executor, id: string, lock = false) {
  const draft = await requireDraft(db, id, lock);
  const { included, leftOut } = await resolveRecipients(db, draft.recipientGuestIds, draft.wedding);
  const content = contentHash(draft);
  // Addresses and greetings too: whoever approves saw exactly these.
  const deliveryHash = hash([content, included.map(({ id, name, email }) => [id, name, email])]);
  return { draft, included, leftOut, contentHash: content, deliveryHash, tested: draft.testedHash === content };
}

const subjectFor = (id: string, view: { contentHash: string; deliveryHash: string }) =>
  `email:${id}:${view.contentHash}:${view.deliveryHash}`;

export async function reviewDraft(id: string) {
  const view = await getDb().transaction((tx) => review(tx, id), { isolationLevel: 'repeatable read', accessMode: 'read only' });
  const { draft } = view;
  const sends = await getDb().select().from(emailSends).where(eq(emailSends.draftId, draft.id));
  const sample = view.included.find((guest) => guest.email) ?? view.included[0];
  return {
    ...view,
    stage: stageOf(draft),
    sends: new Map(sends.map((row) => [row.guestId, row])),
    /** What the passkey signs. */
    approvalSubject: subjectFor(draft.id, view),
    /** Built by the code that sends, so this is the email itself. */
    sample: sample ? { name: sample.name, ...compose(draft, { name: sample.name, email: sample.email ?? '' }) } : null,
  };
}

/** Why this can't be approved, or null. */
export function approvalProblem(view: Awaited<ReturnType<typeof reviewDraft>>): string | null {
  if (!emailEnabled()) return 'Email is turned off on this site.';
  if (!view.tested) return 'Send a test of this exact text first.';
  if (!view.included.some((guest) => guest.email)) return 'Nobody on this list has an email address.';
  const settled = (id: string) => ['sent', 'pending', 'no-email'].includes(view.sends.get(id)?.status ?? '');
  return view.included.every((guest) => settled(guest.id)) ? 'Everyone here has already been emailed.' : null;
}

/** Call only after `verifyConfirm` accepted `approvalSubject`. Refuses if anything it covers has moved since. */
export async function approveDraft(id: string, approvalSubject: string, admin: AdminSession): Promise<void> {
  requireEmailOn();
  await getDb().transaction(async (tx) => {
    const view = await review(tx, id, true);
    if (subjectFor(view.draft.id, view) !== approvalSubject || !view.tested) throw new StaleChangeError();
    checkText(view.draft.subject, view.draft.body);
    await tx
      .update(emailDrafts)
      .set({ approvedHash: view.deliveryHash, approvedAt: new Date(), approvedByAdminId: admin.adminId, sendFinishedAt: null })
      .where(eq(emailDrafts.id, view.draft.id));
    await log(tx, { channel: 'admin', adminId: admin.adminId }, 'email.approved', view.draft.id, {
      subject: view.draft.subject,
      recipients: view.included.length,
    });
  });
}

export interface SendProgress {
  sent: number;
  failed: number;
  /** Resend never answered. May have arrived, so never tried again. */
  unsure: number;
  noEmail: number;
  remaining: number;
  done: boolean;
  /** Set when sending stopped early. */
  problem?: string;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Emails the next few people and says how many are left. Safe to call again, and
 * twice at once: whoever inserts a person's row first is the one who emails them.
 */
export async function sendNext(id: string, send: Sender, { gapMs = GAP_MS, callMs = CALL_MS } = {}): Promise<SendProgress> {
  requireEmailOn();
  const db = getDb();
  const { draft, included, deliveryHash } = await db.transaction((tx) => review(tx, id));
  if (!draft.approvedAt || !draft.approvedHash) throw new InvalidChangeError('This email has not been approved.');
  if (Date.now() - draft.approvedAt.getTime() > APPROVAL_MS) throw new InvalidChangeError('The approval has expired. Approve it again to continue.');
  if (deliveryHash !== draft.approvedHash) throw new StaleChangeError('The text, a person or an address has changed since the approval. Check it and approve again.');
  if (!draft.sendStartedAt) {
    await db.update(emailDrafts).set({ sendStartedAt: new Date() }).where(and(eq(emailDrafts.id, id), isNull(emailDrafts.sendStartedAt)));
  }

  const mine = (guestId: string) => and(eq(emailSends.draftId, id), eq(emailSends.guestId, guestId));
  /** True once per person. A definite failure may be tried once more under a newer approval. */
  const claim = async (guestId: string, status: 'pending' | 'no-email') => {
    const claimed = await db
      .insert(emailSends)
      .values({ draftId: id, guestId, status })
      .onConflictDoUpdate({
        target: [emailSends.draftId, emailSends.guestId],
        set: { status, error: null, updatedAt: new Date() },
        setWhere: and(eq(emailSends.status, 'failed'), lt(emailSends.updatedAt, draft.approvedAt!)),
      })
      .returning({ guestId: emailSends.guestId });
    return claimed.length > 0;
  };

  const readRows = () => db.select().from(emailSends).where(eq(emailSends.draftId, id));
  let rows = await readRows();
  const open = (guestId: string) => {
    const row = rows.find((one) => one.guestId === guestId);
    return !row || (row.status === 'failed' && row.updatedAt < draft.approvedAt!);
  };
  const deadline = Date.now() + callMs;
  let problem: string | undefined;
  let first = true;
  for (const guest of included.filter((one) => open(one.id))) {
    if (Date.now() >= deadline || problem) break;
    if (guest.email && !first) await pause(gapMs);
    // Last look: an invitation can be withdrawn, or a name changed, while the others are sent.
    const [now] = (await resolveRecipients(db, [guest.id], draft.wedding)).included;
    if (now?.name !== guest.name || now.email !== guest.email) {
      problem = 'Sending stopped because someone on the list has changed since the approval. Reload the page, check it and approve again.';
      break;
    }
    if (!guest.email) {
      await claim(guest.id, 'no-email');
      continue;
    }
    first = false;
    if (!(await claim(guest.id, 'pending'))) continue;
    const payload = compose(draft, { name: guest.name, email: guest.email });
    let outcome: Partial<typeof emailSends.$inferInsert>;
    try {
      outcome = { status: 'sent', resendId: await send(payload, { idempotencyKey: `guest-email/${id}/${guest.id}/${draft.approvedAt.getTime()}` }) };
    } catch (error) {
      const status = error instanceof EmailError ? error.status : null;
      const refused = status !== null && status >= 400 && status < 500 && status !== 408 && status !== 409;
      outcome = { status: refused ? 'failed' : 'pending', error: (error instanceof Error ? error.message : 'Unknown error').slice(0, 300) };
      // A bad address is about one person. Anything else would go wrong for everyone after them too.
      if (status !== 400 && status !== 422) problem = 'Sending stopped because the email service refused or did not answer. Approve again later to continue.';
    }
    await db.update(emailSends).set(outcome).where(mine(guest.id));
  }

  rows = await readRows();
  const total = (status: string) => rows.filter((row) => row.status === status).length;
  const remaining = included.filter((guest) => open(guest.id)).length;
  if (remaining === 0) {
    await db.update(emailDrafts).set({ sendFinishedAt: new Date() }).where(and(eq(emailDrafts.id, id), isNull(emailDrafts.sendFinishedAt)));
  }
  return {
    sent: total('sent'),
    failed: total('failed'),
    unsure: total('pending'),
    noEmail: total('no-email'),
    remaining,
    done: remaining === 0,
    ...(problem && { problem }),
  };
}
