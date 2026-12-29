/**
 * Saving and resetting RSVPs in Postgres. Used by the guest site, the admin
 * actions and the scripts, so every path follows the same rules.
 */
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Tx } from '../../db/client';
import { events, guests, rsvpAnswers, rsvpEventChoices, rsvpSubmissions } from '../../db/schema';
import type { RSVPDetails, RSVPResponse, RSVPSubmission } from '../../types';
import { guestNameEdit, preserveFormerName } from '../guest-name';
import { normalize } from '../normalize';
import { notRemoved, readGuests, readHouseholds, type ChangeBatch, type GuestRow, type Row } from './changes';
import type { GuestActionInput, Wedding } from './contract';
import { HOUSEHOLD_CHANGED_MESSAGE, StaleChangeError } from './errors';
import { fullName, isInvitedNow, savedAt, WEDDINGS } from './snapshot';

/** Holds this guest's household, so nobody can be moved in or out, and returns its ID. */
export async function lockHousehold(tx: Tx, guestId: string): Promise<string> {
  const current = async () => {
    const [found] = await tx
      .select({ householdId: guests.householdId })
      .from(guests)
      .where(and(eq(guests.id, guestId), notRemoved));
    return found?.householdId;
  };
  const householdId = await current();
  if (!householdId) throw new StaleChangeError(HOUSEHOLD_CHANGED_MESSAGE);
  await readHouseholds(tx, [householdId], true);
  // They may have been moved or removed while this waited for the lock.
  if ((await current()) !== householdId) throw new StaleChangeError(HOUSEHOLD_CHANGED_MESSAGE);
  return householdId;
}

/** Everyone who replies with this guest for this wedding, locked with their household. */
export async function lockParty(
  tx: Tx,
  guestId: string,
  wedding: Wedding
): Promise<{ householdId: string; party: GuestRow[] }> {
  const householdId = await lockHousehold(tx, guestId);
  // Read again now that the household is held: a split may have finished while waiting.
  const members = await readGuests(tx, and(eq(guests.householdId, householdId), notRemoved)!, true);
  const party = members.filter((member) => isInvitedNow(member, wedding));
  if (!party.some((member) => member.id === guestId)) throw new StaleChangeError(HOUSEHOLD_CHANGED_MESSAGE);
  return { householdId, party };
}

/** Current answers and event choices for these guests, by guest. */
export async function readAnswers(tx: Tx, guestIds: string[], wedding: Wedding) {
  if (guestIds.length === 0) return { answers: new Map<string, Row>(), choices: [] };
  const answers = await tx
    .select()
    .from(rsvpAnswers)
    .where(and(inArray(rsvpAnswers.guestId, guestIds), eq(rsvpAnswers.wedding, wedding)));
  const choices = await tx
    .select({ row: rsvpEventChoices })
    .from(rsvpEventChoices)
    .innerJoin(events, eq(events.id, rsvpEventChoices.eventId))
    .where(and(inArray(rsvpEventChoices.guestId, guestIds), eq(events.wedding, wedding)));
  return {
    answers: new Map(answers.map((row) => [row.guestId, row])),
    choices: choices.map(({ row }) => row),
  };
}

export async function submit(
  batch: ChangeBatch,
  guestId: string,
  submission: RSVPSubmission,
  emails: ReadonlyMap<string, string | null> = new Map()
): Promise<RSVPResponse> {
  const { tx, actor } = batch;
  const wedding = submission.event;
  const { householdId, party } = await lockParty(tx, guestId, wedding);

  // The answer must cover exactly the people who reply together now. Otherwise
  // the form was opened before a split, merge or removal, and saving it would
  // answer for people it no longer speaks for.
  const byId = new Map<string, { name: string; attending: boolean }>();
  const byName = new Map<string, boolean>();
  for (const entry of submission.guestsAttending) {
    if (entry.guestId) byId.set(entry.guestId, entry);
    else byName.set(normalize(entry.name), entry.attending);
  }
  const ids = new Set(party.map((member) => member.id));
  const names = new Set(party.map((member) => normalize(fullName(member))));
  const outsider = [...byId.keys()].some((id) => !ids.has(id)) || [...byName.keys()].some((name) => !names.has(name));
  const missing = byId.size > 0 && party.some((member) => !byId.has(member.id));
  if (outsider || missing) throw new StaleChangeError(HOUSEHOLD_CHANGED_MESSAGE);

  const attends = (member: GuestRow): boolean =>
    byId.get(member.id)?.attending ?? byName.get(normalize(fullName(member))) ?? false;

  const weddingEvents = await tx
    .select({ id: events.id, shown: events.showOnWebsite, removedAt: events.removedAt })
    .from(events)
    .where(eq(events.wedding, wedding));
  const chosen = new Set(submission.eventsAttending);
  for (const id of chosen) {
    if (!weddingEvents.some((event) => event.id === id)) throw new Error(`Not an event of this wedding: ${id}`);
  }

  const coming = submission.guestsAttending.filter((entry) => entry.attending);
  const status =
    coming.length === 0 ? 'Declined' : coming.length === submission.guestsAttending.length ? 'Attending' : 'Partial';
  const guestsAttending = coming.map((entry) => entry.name).join(', ');
  const now = new Date();

  const [saved] = await tx
    .insert(rsvpSubmissions)
    .values({
      wedding,
      householdId,
      kind: 'reply',
      channel: actor.channel,
      submittedByGuestId: actor.guestId ?? null,
      submittedByAdminId: actor.adminId ?? null,
      submittedAt: now,
      createdAt: now,
      receivedVia: actor.channel === 'website' ? 'website' : 'other',
      status,
      guestsAttending,
      dietary: submission.dietary || null,
      message: submission.message || null,
      details: { ...submission.details },
      payload: submission,
    })
    .returning({ id: rsvpSubmissions.id });
  batch.record('rsvp_submissions', saved.id, null, { wedding, householdId, kind: 'reply', status });

  const { answers, choices } = await readAnswers(tx, [...ids], wedding);
  for (const member of party) {
    const attending = attends(member);

    // Nights are asked once per household but a bed is per person: only those
    // coming get them, and anything but a room request clears both. A missing
    // night next to a room request means checked, the form's default.
    const wantsRoom = wedding === 'france' && attending && submission.details?.accommodation === 'yes';
    const answer = {
      attending,
      submissionId: saved.id,
      answeredAt: now,
      stayingFriday: wantsRoom && submission.details?.stayingFriday !== false,
      stayingSaturday: wantsRoom && submission.details?.stayingSaturday !== false,
    };
    const current = answers.get(member.id);
    if (current) await batch.update('rsvp_answers', current, answer);
    else await batch.insert('rsvp_answers', { guestId: member.id, wedding, ...answer });

    // A "no" is stored for every event the form showed. Earlier choices for
    // events since hidden are cleared too, as a new reply always replaces the old.
    const own = new Map(choices.filter((row) => row.guestId === member.id).map((row) => [row.eventId, row]));
    for (const event of weddingEvents) {
      const choice = { attending: attending && chosen.has(event.id), submissionId: saved.id };
      const existing = own.get(event.id);
      if (existing) await batch.update('rsvp_event_choices', existing, choice);
      else if (choice.attending || (event.shown && !event.removedAt)) {
        await batch.insert('rsvp_event_choices', { guestId: member.id, eventId: event.id, ...choice });
      }
    }

    const patch: Partial<GuestRow> = { dietary: submission.dietary || null };
    if (emails.has(member.id)) patch.email = emails.get(member.id);
    // Replying proves the mail arrived. Never moves backwards: Received is last.
    if (wedding === 'nyc' && member.invitedNyc) patch.mailStatusNyc = 'Received';
    if (wedding === 'france' && member.invitedFrance) patch.mailStatusFrance = 'Received';

    const storedName = fullName(member);
    const edit = guestNameEdit(storedName, byId.get(member.id)?.name);
    if (edit) {
      patch.firstName = edit.first;
      patch.lastName = edit.last;
      patch.invitationTitle = edit.title;
      // Keeps the name on their invitation working at login.
      const aka = preserveFormerName(storedName, member.aka);
      if (aka) patch.aka = aka.split('\n');
    }
    await batch.update('guests', member, patch);
  }

  return {
    id: saved.id,
    guestId,
    guestIds: party.map((member) => member.id),
    event: wedding,
    submittedAt: now.toISOString(),
    status,
    guestsAttending,
    dietary: submission.dietary,
    message: submission.message,
    details: submission.details,
    eventsAttending: submission.eventsAttending,
    attendanceById: Object.fromEntries(party.map((member) => [member.id, attends(member)])),
  };
}

/** One person's recorded answer with every default worked out. */
export interface FullAnswer {
  guest: GuestRow;
  attending: boolean;
  eventIds: string[];
  stayingFriday: boolean;
  stayingSaturday: boolean;
}

/**
 * Saves answers given in person, by phone and so on: one submission per
 * household, for only the people listed. The caller holds the households.
 *
 * The form is per household, so its dietary text and room request come from the
 * newest submission. This one becomes the newest without anyone having been
 * asked about those, so it carries the earlier ones along. `payload` holds
 * exactly what was recorded.
 */
export async function recordAnswers(
  batch: ChangeBatch,
  input: Extract<GuestActionInput, { action: 'rsvp.record' }>,
  recorded: FullAnswer[],
  household: GuestRow[]
): Promise<void> {
  const { tx, actor } = batch;
  const { wedding } = input;
  const now = new Date();
  // Noon, so the date reads the same in New York and Paris.
  const received = input.receivedOn ? new Date(`${input.receivedOn}T12:00:00Z`) : now;
  const submittedAt = received < now ? received : now;

  for (const [householdId, answers] of Map.groupBy(recorded, (answer) => answer.guest.householdId)) {
    const members = household.filter((row) => row.householdId === householdId);
    const current = await readAnswers(tx, members.map((row) => row.id), wedding);
    const answered = [...current.answers.values()].filter((row) => row.attending !== null);
    const earlier = answered.length
      ? await tx
          .select()
          .from(rsvpSubmissions)
          .where(inArray(rsvpSubmissions.id, [...new Set(answered.map((row) => row.submissionId as string))]))
      : [];
    const newest = earlier.sort((a, b) => savedAt(b).getTime() - savedAt(a).getTime())[0];

    const details = { ...(newest?.details as RSVPDetails | undefined) };
    const asked = input.answers.filter((answer) => answers.some(({ guest }) => guest.id === answer.guestId));
    if (asked.some((answer) => answer.stayingFriday !== undefined || answer.stayingSaturday !== undefined)) {
      const listed = new Set(answers.map(({ guest }) => guest.id));
      const nights = [...answers, ...answered.filter((row) => !listed.has(row.guestId as string))];
      details.stayingFriday = nights.some((row) => row.stayingFriday === true);
      details.stayingSaturday = nights.some((row) => row.stayingSaturday === true);
      details.accommodation = details.stayingFriday || details.stayingSaturday ? 'yes' : 'no';
    }

    const coming = answers.filter((answer) => answer.attending);
    const status = coming.length === 0 ? 'Declined' : coming.length === answers.length ? 'Attending' : 'Partial';
    const [saved] = await tx
      .insert(rsvpSubmissions)
      .values({
        wedding,
        householdId,
        kind: 'reply',
        channel: actor.channel,
        receivedVia: input.receivedVia,
        submittedByAdminId: actor.adminId ?? null,
        submittedAt,
        createdAt: now,
        status,
        guestsAttending: coming.map(({ guest }) => fullName(guest)).join(', '),
        dietary: newest?.dietary ?? null,
        message: newest?.message ?? null,
        details,
        payload: { ...input, answers: asked },
        notes: input.note ?? '',
      })
      .returning({ id: rsvpSubmissions.id });
    batch.record('rsvp_submissions', saved.id, null, {
      wedding, householdId, kind: 'reply', status, receivedVia: input.receivedVia,
    });

    for (const { guest, eventIds, ...answer } of answers) {
      const values = { ...answer, submissionId: saved.id, answeredAt: submittedAt };
      const existing = current.answers.get(guest.id);
      if (existing) await batch.update('rsvp_answers', existing, values);
      else await batch.insert('rsvp_answers', { guestId: guest.id, wedding, ...values });

      const own = new Map(current.choices.filter((row) => row.guestId === guest.id).map((row) => [row.eventId, row]));
      for (const eventId of new Set([...own.keys(), ...(await shownEvents(tx, wedding)).map((event) => event.id)])) {
        const choice = { attending: eventIds.includes(eventId), submissionId: saved.id };
        const before = own.get(eventId);
        if (before) await batch.update('rsvp_event_choices', before, choice);
        else await batch.insert('rsvp_event_choices', { guestId: guest.id, eventId, ...choice });
      }
    }
  }
}

/** The events a guest can choose. */
export const shownEvents = (tx: Tx, wedding: Wedding) =>
  tx
    .select()
    .from(events)
    .where(and(eq(events.wedding, wedding), eq(events.showOnWebsite, true), isNull(events.removedAt)))
    .orderBy(asc(events.id));

/**
 * Back to "not replied". Nothing is deleted: the reset is a submission of its
 * own, one per household, and the old reply stays in history. The caller holds
 * the households. Returns the guests who had an answer.
 */
export async function resetAnswers(batch: ChangeBatch, rows: GuestRow[], wedding: Wedding): Promise<string[]> {
  const { tx, actor } = batch;
  const { answers, choices } = await readAnswers(tx, rows.map((row) => row.id), wedding);
  const answered = rows.filter((row) => typeof answers.get(row.id)?.attending === 'boolean');
  const now = new Date();

  for (const [householdId, members] of Map.groupBy(answered, (row) => row.householdId)) {
    const [saved] = await tx
      .insert(rsvpSubmissions)
      .values({
        wedding,
        householdId,
        kind: 'reset',
        channel: actor.channel,
        submittedByGuestId: actor.guestId ?? null,
        submittedByAdminId: actor.adminId ?? null,
        submittedAt: now,
        createdAt: now,
        payload: { guestIds: members.map((member) => member.id) },
      })
      .returning({ id: rsvpSubmissions.id });
    batch.record('rsvp_submissions', saved.id, null, { wedding, householdId, kind: 'reset' });

    for (const member of members) {
      await batch.update('rsvp_answers', answers.get(member.id)!, {
        attending: null,
        submissionId: saved.id,
        answeredAt: now,
        stayingFriday: false,
        stayingSaturday: false,
      });
      for (const choice of choices.filter((row) => row.guestId === member.id)) {
        await batch.update('rsvp_event_choices', choice, { attending: false, submissionId: saved.id });
      }
    }
  }
  return answered.map((row) => row.id);
}

export const isWedding = (value: unknown): value is Wedding => WEDDINGS.includes(value as Wedding);
