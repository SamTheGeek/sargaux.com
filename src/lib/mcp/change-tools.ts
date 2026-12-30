/**
 * The tools that change something. Every write goes through `guestActions` or
 * `recordStore`, so checks, history and undo are the same as on `/admin`.
 *
 * Nothing here removes a row, and nothing here ever will: see "MCP server" in
 * docs/plans/2026-12-28-notion-to-postgres.md.
 */
import { asc, eq } from 'drizzle-orm';
import { z } from 'astro/zod';
import { getDb } from '../../db/client';
import { auditLog, RECEIVED_VIA } from '../../db/schema';
import type { Lang } from '../../content/strings';
import { getDefaultLocale } from '../locale-routing';
import { checkRateLimit } from '../rate-limit';
import { MAX_RECIPIENTS, saveDraft, sendTest } from '../guest-email';
import { guestActions, MAILING_ADDRESS_ROW } from '../store/actions';
import { hash } from '../store/changes';
import type { ChangePreview, ChangeResult, EditableTable, GuestActionInput, Wedding } from '../store/contract';
import { InvalidChangeError, StaleChangeError } from '../store/errors';
import { editableColumns, recordStore } from '../store/records';
import { wedding } from './inputs';
import { loadPeople, reading, type ReplyStatus } from './people';
import { RECORD_TABLES } from './read-tools';
import { fingerprintRows, sqlName } from './rows';
import { changed, changeTool, type Tool, type ToolContext } from './tool';
import { rehearse, twoStep } from './two-step';

const id = z.guid();
const guestIds = z.array(id).min(1).max(100);
const code = z.string().max(100).optional().describe('From the preview. Leave out to get a preview first');
const TWO_STEPS = 'Takes two calls: the first returns a preview and a code and changes nothing, the second repeats the same input with the code.';

const values = z.record(z.string().max(50), z.unknown());
const expectedUpdatedAt = z.iso.datetime().optional().describe('updatedAt from when you read it. Refuses if someone has edited it since');
const asDate = (value: string | undefined) => (value === undefined ? undefined : new Date(value));

// ── Guests ──────────────────────────────────────────────────────────────────

/** They decide who can log in, where our emails go, and who is counted and paid for. */
const PREVIEWED_FIELDS = [
  'firstName', 'lastName', 'invitationTitle', 'aka', 'email', 'isStaff', 'isChild', 'isBaby', 'isPlusOne',
];
const GUEST_FIELDS = editableColumns('guests').filter((name) => !['householdId', 'invitedNyc', 'invitedFrance'].includes(name));

/** Previews a record change by doing it and rolling it back, then applies it if the rows haven't moved. */
function recordSteps(table: EditableTable, ids: string[], summary: string, work: () => Promise<ChangeResult>, showNewContact = false) {
  return {
    async preview() {
      return { summary, ...(await rehearse((tx) => fingerprintRows(tx, table, ids), work, showNewContact)) };
    },
    async apply(fingerprint: string) {
      const now = await getDb().transaction((tx) => fingerprintRows(tx, table, ids));
      if (now !== fingerprint) throw new StaleChangeError();
      return work();
    },
  };
}

const editGuest = changeTool({
  name: 'edit_guest',
  title: 'Edit a guest',
  description: `Use this to change one guest’s details. Fields: ${GUEST_FIELDS.join(', ')}. Changing any of ${PREVIEWED_FIELDS.join(', ')} takes two calls: the first returns a preview and a code, the second repeats the same input with the code. Someone is at most one of isPlusOne, isChild, isBaby and isStaff: setting one clears the others. roomPaid is the euros they paid us back for their France room. The postal address and envelope lines belong to the household: use change_record on households. RSVPs, households and invitations have their own tools.`,
  input: z.strictObject({ guestId: id, values, expectedUpdatedAt, code }),
  async run(input, context) {
    const { guestId, values, expectedUpdatedAt, code } = input;
    const fields = Object.keys(values);
    const work = () => recordStore.update('guests', guestId, values, context.caller.actor, asDate(expectedUpdatedAt));
    if (fields.some((field) => PREVIEWED_FIELDS.includes(field))) {
      return twoStep(context, 'edit_guest', input, recordSteps('guests', [guestId], 'Change this guest’s details.', work, true));
    }
    if (code !== undefined) throw new InvalidChangeError('This change needs no code. Send it without one.');
    return changed(await work());
  },
});

/** An assistant sees addresses only while Sam or Margaux have to choose between them. `/admin` always shows them. */
const hideAddresses = (preview: ChangePreview, action: GuestActionInput) => ({
  ...preview,
  rows: preview.rows.map((row) =>
    row.label === MAILING_ADDRESS_ROW ? { ...row, before: row.before && '(hidden)', after: row.after && '(hidden)' } : row
  ),
  ...(preview.choices?.kind === 'merge' && action.action === 'household.merge' && action.addressFrom && {
    choices: { ...preview.choices, addresses: [] },
  }),
});

/** A guest action in two calls. */
const actionTwoStep = (context: ToolContext, tool: string, input: { code?: string } & Record<string, unknown>, action: GuestActionInput) =>
  twoStep(context, tool, input, {
    preview: async () => hideAddresses(await guestActions.preview(action), action),
    apply: (fingerprint) => guestActions.apply(action, context.caller.actor, fingerprint),
  });

const recordRsvp = changeTool({
  name: 'record_rsvp',
  title: 'Record an RSVP',
  description:
    'Use this when someone told Sam or Margaux their answer in person, by phone, by text and so on. Only the people listed change; the rest of the household stays as it was. Sends no email. event_headcount gives event IDs. If it would replace an answer already on record, it takes two calls: the first returns a preview and a code, the second repeats the same input with the code.',
  input: z.strictObject({
    wedding,
    answers: z
      .array(
        z.strictObject({
          guestId: id,
          attending: z.boolean(),
          eventIds: z.array(id).max(30).optional().describe('Leave out for all core events'),
          stayingFriday: z.boolean().optional().describe('France only'),
          stayingSaturday: z.boolean().optional().describe('France only'),
        })
      )
      .min(1)
      .max(20),
    receivedVia: z.enum(RECEIVED_VIA).exclude(['website']),
    receivedOn: z.iso.date().optional().describe('YYYY-MM-DD, if not today'),
    note: z.string().max(5000).optional().describe('Private, for Sam and Margaux'),
    code,
  }),
  async run(input, context) {
    const { code, ...rest } = input;
    const action: GuestActionInput = { action: 'rsvp.record', ...rest };
    if (code === undefined) {
      const { rows, fingerprint } = await guestActions.preview(action);
      const replaces = rows.some((row) => typeof (row.before as { attending?: unknown } | null)?.attending === 'boolean');
      // The fingerprint: if they answer on the website meanwhile, this is refused.
      if (!replaces) return changed(await guestActions.apply(action, context.caller.actor, fingerprint));
    }
    return actionTwoStep(context, 'record_rsvp', input, action);
  },
});

const resetRsvp = changeTool({
  name: 'reset_rsvp',
  title: 'Reset an RSVP',
  description: `Use this to clear the answers of chosen guests for one wedding, so they count as not replied. The old answers stay in history. ${TWO_STEPS}`,
  input: z.strictObject({ guestIds, wedding, code }),
  run: (input, context) => actionTwoStep(context, 'reset_rsvp', input, { action: 'rsvp.reset', guestIds: input.guestIds, wedding: input.wedding }),
});

const envelopeText = z.string().max(300).optional();

const splitHousehold = changeTool({
  name: 'split_household',
  title: 'Split a household',
  description: `Use this to move the chosen people out of a household into a new one together, so each household replies for itself. Everyone keeps their answers. Both households get a new first envelope line, worked out from who is in them, and keep the old lines for logging in. The new household gets a copy of the mailing address: ask whether it is right for them. ${TWO_STEPS}`,
  input: z.strictObject({
    householdId: id,
    guestIds: guestIds.describe('Who moves out'),
    label: z.string().max(200).optional().describe('A private name for the new household'),
    stayingLine: envelopeText.describe('First envelope line for the people who stay. Leave out to have it worked out'),
    leavingLine: envelopeText.describe('First envelope line for the people who move. Leave out to have it worked out'),
    code,
  }),
  run: (input, context) => {
    const { code: _, ...action } = input;
    return actionTwoStep(context, 'split_household', input, { action: 'household.split', ...action });
  },
});

const mergeHouseholds = changeTool({
  name: 'merge_households',
  title: 'Merge households',
  description: `Use this to move everyone from other households into one, so they reply together. Everyone keeps their answers. The preview’s choices list the old envelope lines, a newly worked out one, which is used unless you pass another, and, only when the households have different addresses, those addresses. Ask Sam or Margaux which line they want, and always ask which address is right: never pick one yourself. To choose, get a new preview with envelopeLine or addressFrom. ${TWO_STEPS}`,
  input: z.strictObject({
    intoHouseholdId: id, householdIds: z.array(id).min(1).max(10),
    envelopeLine: envelopeText.describe('One of the lines in the preview’s choices'),
    addressFrom: id.optional().describe('The household whose address to keep. Needed when they differ'),
    code,
  }),
  run: (input, context) => {
    const { code: _, ...action } = input;
    return actionTwoStep(context, 'merge_households', input, { action: 'household.merge', ...action });
  },
});

const weddings = z.array(wedding).min(1).max(2);

const disableGuests = changeTool({
  name: 'disable_guests',
  title: 'Withdraw invitations',
  description: `Use this to withdraw guests’ invitations to one or both weddings. They leave the headcounts, budget and emails, and can’t log in once they have no invitation left. Their answers are kept. ${TWO_STEPS}`,
  input: z.strictObject({ guestIds, weddings, code }),
  run: (input, context) =>
    actionTwoStep(context, 'disable_guests', input, { action: 'guest.disable', guestIds: input.guestIds, weddings: input.weddings }),
});

const enableGuests = changeTool({
  name: 'enable_guests',
  title: 'Restore or add invitations',
  description: `Use this to restore withdrawn invitations, or to invite people already on the guest list to a wedding that hasn’t taken place yet. Earlier answers come back. ${TWO_STEPS}`,
  input: z.strictObject({ guestIds, weddings, code }),
  run: (input, context) =>
    actionTwoStep(context, 'enable_guests', input, { action: 'guest.enable', guestIds: input.guestIds, weddings: input.weddings }),
});

// ── Planning ────────────────────────────────────────────────────────────────

const ADDABLE = [
  'expenses', 'payments', 'vendors', 'gifts', 'events', 'planningPages', 'fileLinks',
] as const satisfies readonly EditableTable[];
const CHANGEABLE = [...RECORD_TABLES, 'gifts', 'households'] as const satisfies readonly EditableTable[];
const fieldList = (tables: readonly EditableTable[]) => tables.map((table) => `${table}: ${editableColumns(table).join(', ')}`).join('. ');

/** The rule itself is in `ChangeBatch`, so undo and bulk edits follow it too. */
const EVENT_RULE =
  'An event guests can already see can only have its notes changed here, and an event can’t be shown or cancelled here: Sam or Margaux do that on /admin/events. They also set the nightly room price themselves, on /admin/housing.';

const addRecord = changeTool({
  name: 'add_record',
  title: 'Add a planning record',
  description: `Use this to add an expense, payment, vendor, gift, event, planning page or file entry. Amounts are plain numbers: US dollars for New York, euros for France. A file entry is a name with a path or link; the file itself isn’t stored. New events start hidden from the website, and Sam or Margaux show them. Fields by table: ${fieldList(ADDABLE)}.`,
  input: z.strictObject({ table: z.enum(ADDABLE), values }),
  async run({ table, values }, { caller }) {
    return changed(await recordStore.create(table, values, caller.actor));
  },
  destructive: false,
});

const changeRecord = changeTool({
  name: 'change_record',
  title: 'Change a planning record',
  description: `Use this to change one record other than a guest, including its notes. Only the fields given change. A household’s envelopeNames decide who can log in, so changing them takes two calls: the first returns a preview and a code, the second repeats the same input with the code. The first line goes on new envelopes; keep the others, which guests use to log in. ${EVENT_RULE} Fields by table: ${fieldList(CHANGEABLE)}.`,
  input: z.strictObject({ table: z.enum(CHANGEABLE), id: z.string().min(1).max(100), values, expectedUpdatedAt, code }),
  async run(input, context) {
    const { table, id, values, expectedUpdatedAt, code } = input;
    const work = () => recordStore.update(table, id, values, context.caller.actor, asDate(expectedUpdatedAt));
    if (table === 'households' && 'envelopeNames' in values) {
      return twoStep(context, 'change_record', input, recordSteps(table, [id], 'Change this household’s envelope lines.', work));
    }
    if (code !== undefined) throw new InvalidChangeError('This change needs no code. Send it without one.');
    return changed(await work());
  },
});

const bulkEdit = changeTool({
  name: 'bulk_edit',
  title: 'Bulk edit',
  description: `Use this to set one field to the same value on many rows. The preview lists every row. Names, login aliases and emails can’t be changed this way. ${EVENT_RULE} Tables: guests, ${CHANGEABLE.join(', ')}. ${TWO_STEPS}`,
  input: z.strictObject({
    table: z.enum(['guests', ...CHANGEABLE]),
    ids: z.array(z.string().min(1).max(100)).min(1).max(300),
    field: z.string().min(1).max(50),
    value: z.unknown().describe('The new value, or null to clear it'),
    code,
  }),
  async run(input, context) {
    const { table, ids, field, value } = input;
    // One mistake would send every guest's email to the same place.
    if (table === 'guests' && field === 'email') throw new InvalidChangeError('Change email addresses one guest at a time, with edit_guest.');
    const work = () => recordStore.updateMany(table, ids, { [field]: value ?? null }, context.caller.actor);
    return twoStep(context, 'bulk_edit', input, recordSteps(table, ids, `Set ${field} on ${new Set(ids).size} rows of ${sqlName(table)}.`, work));
  },
});

// ── Undo ────────────────────────────────────────────────────────────────────

const undoChange = changeTool({
  name: 'undo_change',
  title: 'Undo a change',
  description: `Use this to reverse one earlier change, or a whole bulk edit, by its batchId from get_history. Refuses if anything in it has been edited since. An undo can itself be undone. Emails, sign-in changes and data imports can’t be undone here. ${TWO_STEPS}`,
  input: z.strictObject({ batchId: id, code }),
  async run(input, context) {
    const { batchId } = input;
    const logged = await getDb().select().from(auditLog).where(eq(auditLog.batchId, batchId)).orderBy(asc(auditLog.id));
    if (logged.some((entry) => entry.action.startsWith('access.'))) throw new InvalidChangeError("Sign-in history can't be undone.");
    // One of these can cover the whole guest list.
    if (logged.some((entry) => ['import', 'script'].includes(entry.channel))) {
      throw new InvalidChangeError("An import or a script's change can't be undone from here.");
    }
    const work = () => guestActions.undo(batchId, context.caller.actor);
    // History never changes, and `undo` itself refuses if a row has moved since.
    const fingerprint = hash(logged.map((entry) => entry.id));
    return twoStep(context, 'undo_change', input, {
      preview: async () => ({ summary: `Undo "${logged[0]?.action ?? ''}".`, ...(await rehearse(async () => fingerprint, work)) }),
      apply: async (expected) => {
        if (expected !== fingerprint) throw new StaleChangeError();
        return work();
      },
    });
  },
});

// ── Guest email ─────────────────────────────────────────────────────────────

/** Picked here, so an assistant never has to copy out hundreds of IDs and miss one. */
const inGroup = (to: Wedding, statuses: ReplyStatus[]): Promise<{ id: string; language: Lang }[]> =>
  reading(async (tx) => {
    const { guests: people } = await loadPeople(tx);
    return people.filter((person) => statuses.includes(person.status[to])).map(({ row }) => ({ id: row.id, language: getDefaultLocale(row.country) }));
  });

const draftEmail = changeTool({
  name: 'draft_guest_email',
  title: 'Draft a guest email',
  description:
    'Use this to write an email to guests, or to rewrite a draft that isn’t approved yet by giving its draftId. Nothing is sent. Each person gets their own email starting "Dear {name}," or, in French, "Bonjour {name},", so don’t write a greeting. An email is in one language. To reach everyone, make one draft in English and one in French: a group only takes in the people who see the site in that language. The body may use blank lines between paragraphs, "- " bullets, **bold** and [text](https://link). Test guests, staff and people without a current invitation to that wedding are left out, and the result says who. Choose people with group or guestIds, not both.',
  input: z.strictObject({
    draftId: id.optional(),
    wedding: wedding.describe('Only people invited to this wedding are kept'),
    language: z.enum(['en', 'fr']).describe('What the subject and body are written in'),
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(20_000),
    group: z
      .array(z.enum(['attending', 'declined', 'awaiting reply']))
      .min(1)
      .optional()
      .describe('Everyone with one of these answers for this wedding who sees the site in this language, worked out now. All three together is everyone invited'),
    guestIds: z.array(id).min(1).max(MAX_RECIPIENTS).optional().describe('Particular people'),
  }),
  async run({ group, guestIds, ...email }, { caller, site }) {
    if (Boolean(group) === Boolean(guestIds)) throw new InvalidChangeError('Choose people with either group or guestIds.');
    const people = group && (await inGroup(email.wedding, group));
    const chosen = people ? people.filter((one) => one.language === email.language) : [];
    if (people && chosen.length === 0) throw new InvalidChangeError('Nobody in that group sees the site in this language.');
    const { draftId, included, leftOut } = await saveDraft({ ...email, guestIds: guestIds ?? chosen.map((one) => one.id) }, caller.actor);
    const others = people ? people.length - chosen.length : 0;
    const mismatched = included.filter((guest) => guest.siteLanguage !== email.language);
    return {
      data: {
        done: true,
        draftId,
        recipients: included.length,
        leftOut,
        withoutEmail: included.filter((guest) => !guest.email).map(({ id, name }) => ({ id, name })),
        ...(others > 0 && {
          otherLanguage: `${others} more in this group see the site in ${email.language === 'fr' ? 'English' : 'French'} and are not on this draft. They need their own.`,
        }),
        ...(mismatched.length > 0 && { seeTheSiteInAnotherLanguage: mismatched.map(({ id, name }) => ({ id, name })) }),
        next: 'Send a test with send_test_email. Then Sam or Margaux approves it with a passkey on the approval page.',
        approvalPage: `${site.origin}/admin/email/${draftId}`,
      },
    };
  },
  destructive: false,
});

const TESTS_PER_HOUR = 10;

const testEmail = changeTool({
  name: 'send_test_email',
  title: 'Send a test email',
  description:
    'Use this to send the exact draft to Sam and Margaux only. Every change to the draft needs a new test before it can be approved. No tool can send to guests: that happens on the approval page, with a passkey.',
  input: z.strictObject({ draftId: id }),
  async run({ draftId }, { caller, site, sendEmail }) {
    const limit = checkRateLimit(`email-test:${caller.actor.adminId}`, TESTS_PER_HOUR, 60 * 60 * 1000);
    if (!limit.ok) throw new InvalidChangeError('Too many tests in the last hour. Try again later.');
    const { sentTo } = await sendTest(draftId, caller.actor, sendEmail);
    return { data: { done: true, sentTo, approvalPage: `${site.origin}/admin/email/${draftId}` } };
  },
  destructive: false,
  openWorld: true,
});

export const CHANGE_TOOLS: Tool[] = [
  editGuest, recordRsvp, resetRsvp, splitHousehold, mergeHouseholds, disableGuests, enableGuests,
  addRecord, changeRecord, bulkEdit, undoChange, draftEmail, testEmail,
];
