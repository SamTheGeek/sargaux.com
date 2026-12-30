/** Nothing here can send mail: every sender is a fake, and there is no Resend key. */
import { eq, sql } from 'drizzle-orm';
import * as s from '../src/db/schema';
import type { Database } from '../src/db/client';
import { sendSample } from '../src/lib/admin/automatic-emails';
import { recordStore } from '../src/lib/store/records';
import { EmailError, type EmailPayload } from '../src/lib/email';
import { contentHash, reviewDraft, sendNext, type Sender } from '../src/lib/guest-email';
import { resetRateLimitsForTests } from '../src/lib/rate-limit';
import { POST as options } from '../src/pages/api/admin/auth/options';
import { POST as approve } from '../src/pages/api/admin/email/approve';
import { POST as wordsRoute } from '../src/pages/api/admin/email/words';
import { approveWords, loadSuggestion } from '../src/lib/admin/email-words';
import { POST as send } from '../src/pages/api/admin/email/send';
import { people, signedIn } from './helpers-admin';
import { connectApp, expect, test } from './helpers-mcp';
import { addHousehold } from './helpers-store';
import { FakeBrowser } from './helpers-webauthn';

const FLAG = 'FEATURE_GLOBAL_EMAIL_ENABLED';
const saved = { flag: process.env[FLAG], key: process.env.RESEND_API_KEY };
test.beforeEach(() => {
  resetRateLimitsForTests();
  process.env[FLAG] = 'true';
  process.env.FEATURE_GLOBAL_POSTGRES_BACKEND = 'true';
  delete process.env.RESEND_API_KEY;
});
test.afterEach(() => {
  delete process.env[FLAG];
  delete process.env.FEATURE_GLOBAL_POSTGRES_BACKEND;
  if (saved.flag !== undefined) process.env[FLAG] = saved.flag;
  if (saved.key !== undefined) process.env.RESEND_API_KEY = saved.key;
});

async function setUp(db: Database) {
  await addHousehold(db, [
    { firstName: 'Samuel', lastName: 'Gross', email: 'sam@example.com' },
    { firstName: 'Margaux', lastName: 'Ancel', email: 'margaux@example.com' },
  ]);
  const { sam } = await people(db);
  const { guests } = await addHousehold(db, [
    { firstName: 'Ana', lastName: 'Belmonte', email: 'ana@example.com' },
    { firstName: 'Bo', lastName: 'Carraway', email: 'bo@example.com' },
    { firstName: 'Cleo', lastName: 'Dune', email: 'cleo@example.com' },
    { firstName: 'Dov', lastName: 'Ember' },
  ]);
  const app = await connectApp(db, sam.id);
  const ids = guests.map((guest) => guest.id);
  const text = { wedding: 'france' as const, language: 'en' as const, subject: 'Train times', body: 'The train leaves at **noon**.\n\n[Tickets](https://example.com/t)' };
  const draft = async (guestIds = ids) => (await app.tool('draft_guest_email', { ...text, guestIds })).draftId as string;
  return { app, sam, guests, ids, text, draft };
}

/** Signs in and approves the way the page does. */
async function approver(db: Database, adminId: string) {
  const { browser, passkey } = await signedIn(db, adminId);
  const answerFor = async (subject: string) => passkey.get((await browser.post(options, { purpose: 'confirm', subject })).body);
  return {
    browser,
    answerFor,
    async approve(id: string) {
      const { approvalSubject } = await reviewDraft(id);
      return browser.post(approve, { id, response: await answerFor(approvalSubject) });
    },
  };
}

function outbox(fail: (to: string) => EmailError | null = () => null) {
  const mail: EmailPayload[] = [];
  const sender: Sender = async (payload) => {
    const error = fail(payload.to as string);
    if (error) throw error;
    mail.push(payload);
    return `resend-${mail.length}`;
  };
  return { mail, sender, to: () => mail.map((one) => one.to).sort() };
}
const fast = { gapMs: 0 };

test('drafts leave out test guests, staff and the uninvited, and a test goes to Sam and Margaux only', async ({ db }) => {
  const { app, ids, text } = await setUp(db);
  const { guests: others } = await addHousehold(db, [
    { firstName: 'Robot', isTest: true, email: 'robot@example.com' },
    { firstName: 'Pat', lastName: 'Lens', isStaff: true, email: 'pat@example.com' },
    { firstName: 'Nia', lastName: 'Yorker', invitedFrance: false, email: 'nia@example.com' },
    { firstName: 'Ola', lastName: 'Withdrawn', disabledFranceAt: new Date(), email: 'ola@example.com' },
  ]);
  const made = await app.tool('draft_guest_email', { ...text, guestIds: [...ids, ...others.map((guest) => guest.id)] });
  expect(made).toMatchObject({ recipients: 4, withoutEmail: [{ id: ids[3] }] });
  expect(made.leftOut.map((one: { id: string }) => one.id).sort()).toEqual(others.map((guest) => guest.id).sort());
  expect(app.mail).toEqual([]);

  // A parent who can look has a passkey and an address too, and gets none of this.
  await db.insert(s.admins).values({ name: 'Nia', role: 'viewer', guestId: others[2].id, webauthnUserId: new Uint8Array(32) });
  expect((await app.tool('send_test_email', { draftId: made.draftId })).sentTo).toEqual(['Margaux', 'Sam']);
  expect(app.mail.map((one) => one.to)).toEqual(['margaux@example.com', 'sam@example.com']);
  expect(app.mail[1]).toMatchObject({ subject: text.subject, text: expect.stringContaining('Dear Samuel Gross,') });
  expect((await app.tool('list_email_drafts')).drafts).toMatchObject([{ stage: 'ready to approve' }]);

  // Joined emoji are one character to a reader, and must arrive as one.
  const family = '👨‍👩‍👧 ❤️ 👍🏽 1️⃣';
  const withEmoji = await app.tool('draft_guest_email', { ...text, body: family, guestIds: ids });
  expect((await reviewDraft(withEmoji.draftId)).sample).toMatchObject({ text: expect.stringContaining(family), html: expect.stringContaining(family) });
  await db.delete(s.emailDrafts).where(eq(s.emailDrafts.id, withEmoji.draftId));

  // One changed word and it needs a new test.
  await app.tool('draft_guest_email', { ...text, draftId: made.draftId, body: 'The train leaves at one.', guestIds: ids });
  expect((await app.tool('list_email_drafts')).drafts).toMatchObject([{ stage: 'needs a test' }]);
  for (const bad of ['a\u202eb', 'a\u200bb', 'a\u3164b', 'a\u{e0041}b', 'a\u2800b', 'a\u200db', '😀\u200d b', 'a\ufe0fb']) expect((await app.tool('draft_guest_email', { ...text, body: bad, guestIds: ids })).isError).toBe(true);
});

test('a group is worked out from the guest list, so nobody has to be named', async ({ db }) => {
  const { app, ids, text } = await setUp(db);
  await addHousehold(db, [
    { firstName: 'Pat', lastName: 'Lens', isStaff: true, email: 'pat@example.com' },
    { firstName: 'Ola', lastName: 'Withdrawn', disabledFranceAt: new Date(), email: 'ola@example.com' },
  ]);
  const recorded = await app.tool('record_rsvp', {
    wedding: 'france',
    receivedVia: 'phone',
    answers: [
      { guestId: ids[0], attending: true },
      { guestId: ids[1], attending: false },
    ],
  });
  expect(recorded.isError).toBeFalsy();
  const sentTo = async (group: string[]) => {
    const { draftId } = await app.tool('draft_guest_email', { ...text, group });
    const [row] = await db.select().from(s.emailDrafts).where(eq(s.emailDrafts.id, draftId));
    return row.recipientGuestIds;
  };
  expect(await sentTo(['attending'])).toEqual([ids[0]]);
  expect(await sentTo(['declined'])).toEqual([ids[1]]);
  // Sam and Margaux, plus the two who haven't answered.
  const waiting = await sentTo(['awaiting reply']);
  expect(waiting).toHaveLength(4);
  expect(waiting).toEqual(expect.arrayContaining([ids[2], ids[3]]));
  expect(await sentTo(['attending', 'declined', 'awaiting reply'])).toHaveLength(6);
  expect((await app.tool('draft_guest_email', text)).isError).toBe(true);
  expect((await app.tool('draft_guest_email', { ...text, group: ['attending'], guestIds: ids })).isError).toBe(true);
});

test('French goes to French-speaking guests, with a French greeting, and says who is left', async ({ db }) => {
  const { app, ids, text } = await setUp(db);
  await db.update(s.guests).set({ country: 'FRANCE' }).where(eq(s.guests.id, ids[0]));
  const group = ['awaiting reply'];
  const french = { ...text, language: 'fr' as const, subject: 'Horaires', body: 'Le train part à midi.' };

  const made = await app.tool('draft_guest_email', { ...french, group });
  expect(made).toMatchObject({ recipients: 1, otherLanguage: expect.stringMatching(/^5 more .* English/) });
  const { included, sample } = await reviewDraft(made.draftId);
  expect(included.map((guest) => guest.id)).toEqual([ids[0]]);
  expect(sample).toMatchObject({ text: expect.stringMatching(/^Bonjour Ana Belmonte,/), html: expect.stringContaining('<html lang="fr">') });
  await app.tool('send_test_email', { draftId: made.draftId });
  expect(app.mail.at(-1)).toMatchObject({ text: expect.stringMatching(/^Bonjour Samuel Gross,/) });

  const english = await app.tool('draft_guest_email', { ...text, group });
  expect(english).toMatchObject({ recipients: 5, otherLanguage: expect.stringMatching(/^1 more .* French/) });
  // Named people are kept, whatever their language, but pointed out.
  const named = await app.tool('draft_guest_email', { ...french, guestIds: ids.slice(0, 2) });
  expect(named).toMatchObject({ recipients: 2, seeTheSiteInAnotherLanguage: [{ id: ids[1] }] });
  // Switching the language alone needs a new test.
  await app.tool('draft_guest_email', { ...french, language: 'en', draftId: made.draftId, guestIds: [ids[0]] });
  expect((await reviewDraft(made.draftId)).tested).toBe(false);
});

test('only a passkey, used for exactly this email, approves it', async ({ db }) => {
  const { app, sam, ids, text, draft } = await setUp(db);
  const id = await draft();
  const { browser, answerFor, approve: approveIt } = await approver(db, sam.id);
  expect((await approveIt(id)).body.message).toContain('test');
  await app.tool('send_test_email', { draftId: id });

  const { approvalSubject } = await reviewDraft(id);
  expect(approvalSubject).toContain(`email:${id}:${contentHash({ ...text, recipientGuestIds: ids })}`);
  expect((await new FakeBrowser().post(approve, { id, response: await answerFor(approvalSubject) })).status).toBe(401);
  expect((await browser.post(approve, { id, response: await answerFor('reverify') })).status).toBe(403);
  expect((await browser.post(approve, { id })).status).toBe(403);
  const otherSite = await browser.post(approve, { id, response: await answerFor(approvalSubject) }, 'https://evil.example');
  expect(otherSite.status).toBe(403);

  // What the page showed is what is signed: a new address or a new text voids the answer.
  const signed = await answerFor(approvalSubject);
  await db.update(s.guests).set({ email: 'new@example.com' }).where(eq(s.guests.id, ids[0]));
  expect((await browser.post(approve, { id, response: signed })).status).toBe(403);
  // A forged "tested" and stored hash don't help: both are worked out again.
  const [stored] = await db.select().from(s.emailDrafts);
  await db.update(s.emailDrafts).set({ body: 'Send money', testedHash: stored.contentHash });
  expect((await approveIt(id)).status).toBe(409);
  await db.update(s.emailDrafts).set({ body: stored.body, wedding: 'nyc' });
  expect((await approveIt(id)).status).toBe(409);
  await db.update(s.emailDrafts).set({ wedding: 'france' });

  const box = outbox();
  await expect(sendNext(id, box.sender, fast)).rejects.toThrow('not been approved');
  expect((await approveIt(id)).status).toBe(200);
  expect((await app.tool('draft_guest_email', { ...text, draftId: id, body: 'Too late', guestIds: ids })).isError).toBe(true);
  expect(box.mail).toEqual([]);
});

test('everyone is emailed once, however often and however many at a time it is sent', async ({ db }) => {
  const { app, sam, ids, draft } = await setUp(db);
  const id = await draft();
  await app.tool('send_test_email', { draftId: id });
  const { approve: approveIt } = await approver(db, sam.id);
  await approveIt(id);
  const box = outbox();
  await Promise.all([1, 2, 3].map(() => sendNext(id, box.sender, fast)));
  expect(await sendNext(id, box.sender, fast)).toEqual({ sent: 3, failed: 0, unsure: 0, noEmail: 1, remaining: 0, done: true });
  expect(box.to()).toEqual(['ana@example.com', 'bo@example.com', 'cleo@example.com']);
  expect(box.mail[0].text).toMatch(/^Dear (Ana Belmonte|Bo Carraway|Cleo Dune),/);
  const rows = await db.select().from(s.emailSends);
  expect(rows).toHaveLength(ids.length);
  expect((await approveIt(id)).body.message).toContain('already been emailed');
  expect((await app.tool('list_email_drafts')).drafts).toMatchObject([{ stage: 'sent', sent: 3 }]);
});

test('an unanswered send is never retried; a refused one is, after a new approval', async ({ db }) => {
  const { app, sam, guests, draft } = await setUp(db);
  const id = await draft();
  await app.tool('send_test_email', { draftId: id });
  const { approve: approveIt } = await approver(db, sam.id);
  await approveIt(id);
  const order = guests.slice(0, 3).sort((a, b) => (a.id < b.id ? -1 : 1)).map((guest) => guest.email!);

  const badAddress = outbox((to) => (to === order[0] ? new EmailError('Bad address', 422) : to === order[1] ? new EmailError('No answer', null) : null));
  const first = await sendNext(id, badAddress.sender, fast);
  expect(first).toMatchObject({ sent: 0, failed: 1, unsure: 1, done: false, problem: expect.any(String) });

  const box = outbox();
  await sendNext(id, box.sender, fast);
  expect(box.to()).toEqual([order[2]]);
  await approveIt(id);
  expect(await sendNext(id, box.sender, fast)).toMatchObject({ sent: 2, failed: 0, unsure: 1, done: true });
  expect(box.to()).toEqual([order[0], order[2]].sort());
});

test('sending stops when a person changes, the approval is old, or email is off', async ({ db }) => {
  const { app, sam, ids, draft } = await setUp(db);
  const id = await draft();
  const { browser, approve: approveIt } = await approver(db, sam.id);
  process.env[FLAG] = 'false';
  expect((await app.tool('send_test_email', { draftId: id })).error).toContain('turned off');
  expect(app.mail).toEqual([]);
  process.env[FLAG] = 'true';
  await app.tool('send_test_email', { draftId: id });
  await approveIt(id);
  const box = outbox();

  process.env[FLAG] = 'false';
  expect((await browser.post(send, { id })).status).toBe(409);
  expect((await approveIt(id)).status).toBe(409);
  process.env[FLAG] = 'true';
  // After a rollback to Notion.
  process.env.FEATURE_GLOBAL_POSTGRES_BACKEND = 'false';
  expect((await browser.post(send, { id })).status).toBe(503);
  process.env.FEATURE_GLOBAL_POSTGRES_BACKEND = 'true';
  expect((await new FakeBrowser().post(send, { id })).status).toBe(401);

  // Still invited to New York, but this email is about France.
  await db.update(s.guests).set({ disabledFranceAt: new Date() }).where(eq(s.guests.id, ids[0]));
  await expect(sendNext(id, box.sender, fast)).rejects.toThrow('has changed since the approval');
  // Approving again covers only the people left.
  await approveIt(id);
  await db.update(s.emailDrafts).set({ approvedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) });
  await expect(sendNext(id, box.sender, fast)).rejects.toThrow('expired');
  await approveIt(id);
  await sendNext(id, box.sender, fast);
  expect(box.to()).toEqual(['bo@example.com', 'cleo@example.com']);
});

test('someone who changes while the others are being emailed is not emailed', async ({ db }) => {
  const { app, sam, guests, draft } = await setUp(db);
  const order = guests.slice(0, 3).sort((a, b) => (a.id < b.id ? -1 : 1));
  const { approve: approveIt } = await approver(db, sam.id);
  const changes = [{ disabledFranceAt: new Date() }, { email: 'moved@example.com' }, { lastName: 'Renamed' }, { isStaff: true }];
  for (const change of changes) {
    const id = await draft(order.map((guest) => guest.id));
    await app.tool('send_test_email', { draftId: id });
    expect((await approveIt(id)).status).toBe(200);
    const mail: unknown[] = [];
    const progress = await sendNext(id, async (payload) => {
      mail.push(payload.to);
      await db.update(s.guests).set(change).where(eq(s.guests.id, order[1].id));
      return 'x';
    }, fast);
    expect(progress).toMatchObject({ sent: 1, remaining: 2, done: false, problem: expect.stringContaining('has changed') });
    expect(mail).toEqual([order[0].email]);
    expect(await db.select().from(s.emailSends).where(eq(s.emailSends.draftId, id))).toHaveLength(1);
    const { email, lastName } = order[1];
    await db.update(s.guests).set({ disabledFranceAt: null, isStaff: false, email, lastName }).where(eq(s.guests.id, order[1].id));
    resetRateLimitsForTests();
  }
});

test('a test of an automatic email goes to the two of us, with the text as it is saved', async ({ db }) => {
  await setUp(db);
  await recordStore.update('siteText', 'emails.confirmation.closingAttending', { fr: 'À très vite !', frenchStatus: 'check' }, { channel: 'admin' });
  const mail: EmailPayload[] = [];
  const fake: Sender = async (payload) => (mail.push(payload), 'fake');
  expect(await sendSample('coming', 'fr', fake)).toEqual(['Margaux', 'Sam']);
  expect(mail.map((one) => one.to)).toEqual(['margaux@example.com', 'sam@example.com']);
  expect(mail[1].text).toContain('Bonjour Samuel Gross,');
  expect(mail[1].text).toContain('À très vite !');

  process.env[FLAG] = 'false';
  await expect(sendSample('coming', 'fr', fake)).rejects.toThrow(/turned off/);
  expect(mail).toHaveLength(2);
});

test('an assistant’s new words for an email wait for a passkey, by every route', async ({ db }) => {
  const { app, sam } = await setUp(db);
  const { browser, answerFor } = await approver(db, sam.id);
  const key = 'emails.confirmation.closingAttending';
  const stored = async () => (await db.select().from(s.siteText).where(eq(s.siteText.key, key)))[0];
  const suggest = async (english: string) => {
    const made = await app.tool('edit_site_text', { key, english });
    expect(made).toMatchObject({ done: false, after: { english } });
    expect(made.next).toContain('browser tab');
    expect(made).not.toHaveProperty('code');
    return made.approvalPage.match(/\/admin\/email\/words\/([\w-]+)$/)[1] as string;
  };
  const answer = (id: string, response: unknown) => browser.post(wordsRoute, { op: 'approve', id, response });
  const subjectOf = async (id: string) => (await loadSuggestion(id))!.subject;

  const first = await suggest('See you there!');
  expect(await stored()).toBeUndefined();
  const id = await suggest('See you in France!');
  expect(await loadSuggestion(first), 'replaced by the second').toBeNull();

  const subject = await subjectOf(id);
  expect((await answer(id, undefined)).status).toBe(403);
  expect((await answer(id, await answerFor('reverify'))).status).toBe(403);
  // Words changed after the page was opened are not the ones that were signed.
  const signed = await answerFor(subject);
  const [row] = await db.select().from(s.pendingChanges).where(eq(s.pendingChanges.codeHash, id));
  await db.update(s.pendingChanges).set({ input: { key, values: { en: 'Send money' } } }).where(eq(s.pendingChanges.codeHash, id));
  expect((await answer(id, signed)).status).toBe(403);
  await db.update(s.pendingChanges).set({ input: row.input }).where(eq(s.pendingChanges.codeHash, id));
  expect(await stored()).toBeUndefined();

  const approved = await answer(id, await answerFor(subject));
  expect(approved.status).toBe(200);
  expect(await stored()).toMatchObject({ en: 'See you in France!', frenchStatus: 'check' });
  const [entry] = await db.select().from(s.auditLog).where(eq(s.auditLog.batchId, approved.body.batchId));
  expect(entry).toMatchObject({ channel: 'admin', adminId: sam.id });
  expect((await answer(id, await answerFor(subject))).status, 'used once').toBe(409);

  // Nor by undoing, or through a deadline an email mentions.
  expect((await app.tool('undo_change', { batchId: approved.body.batchId })).error).toContain('passkey');
  expect((await stored()).en).toBe('See you in France!');
  const deadline = { key: 'france.rsvp.deadlineDate', english: 'March 3' };
  expect((await app.tool('edit_site_text', deadline)).code).toBeTruthy();
  await recordStore.update('siteText', key, { en: 'Reply by {France RSVP deadline}!' }, { channel: 'admin' });
  expect((await app.tool('edit_site_text', deadline)).approvalPage).toContain('/admin/email/words/');

  // The signature covers the finished email: a deadline only the suggestion mentions can't change after it was read.
  const nyc = { key: 'nyc.rsvp.deadlineDate', english: 'March 4' };
  const dated = await suggest('Not by {New York RSVP deadline}!');
  const readFirst = await subjectOf(dated);
  const signedFirst = await answerFor(readFirst);
  const { code } = await app.tool('edit_site_text', nyc);
  expect((await app.tool('edit_site_text', { ...nyc, code })).done).toBe(true);
  expect((await answer(dated, signedFirst)).status).toBe(403);
  // Nor while the approval is being saved: it waits for an edit under way, then sees it.
  const readAgain = await subjectOf(dated);
  let approval: Promise<unknown> = Promise.resolve();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('site_text_links'))`);
    await tx.update(s.siteText).set({ en: 'March 5' }).where(eq(s.siteText.key, nyc.key));
    approval = approveWords(dated, readAgain, { adminId: sam.id } as Parameters<typeof approveWords>[2]).then(
      () => 'approved',
      (error: unknown) => (error as Error).constructor.name
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(await approval).toBe('StaleChangeError');
  expect((await stored()).en).toBe('Reply by {France RSVP deadline}!');
  expect((await answer(dated, await answerFor(await subjectOf(dated)))).status).toBe(200);
  expect((await stored()).en).toBe('Not by {New York RSVP deadline}!');

  // An edit by one of us in the meantime wins, and a suggestion can be dropped.
  const late = await suggest('Too late');
  await recordStore.update('siteText', key, { en: 'Ours' }, { channel: 'admin' });
  expect((await answer(late, await answerFor(await subjectOf(late)))).status).toBe(409);
  expect((await browser.post(wordsRoute, { op: 'discard', id: late })).status).toBe(200);
  expect(await loadSuggestion(late)).toBeNull();
  expect((await stored()).en).toBe('Ours');

  // A new address isn't even suggested.
  expect((await app.tool('edit_site_text', { key, english: 'Go to example.org' })).error).toContain('/admin/text');
});
