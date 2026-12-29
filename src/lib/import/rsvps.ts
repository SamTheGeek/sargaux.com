/**
 * Turns party-level Notion responses into one answer per guest.
 *
 * Attendance is always decided by `memberAttendedResponse`. Where the guest's
 * own row in Notion says something else, the response wins for now and the
 * difference is listed for Sam; nothing is settled quietly.
 */
import { memberAttendedResponse, type RSVPStatus } from '../rsvp-attendance';
import { normalize } from '../normalize';
import type { Wedding } from '../store/contract';
import { canonical, stableId } from './ids';
import { checked, lines, multi, prop, relation, rowsOf, select, status, text, textOrNull } from './notion';
import type { NotionExport, NotionRow } from './notion';

/** What a response says. Two copies with the same content are the same reply. */
export interface ResponseContent {
  wedding: Wedding;
  status: RSVPStatus;
  submittedAt: string;
  guestIds: string[];
  guestsAttending: string;
  dietary: string | null;
  message: string | null;
  /** Without the two lists below, as `parseRSVPPage` does. */
  details: Record<string, unknown>;
  eventIds: string[];
  attendanceById?: Record<string, boolean>;
}

export function readResponse(row: NotionRow): ResponseContent {
  const label = select(row, 'Event');
  const answer = select(row, 'Status');
  const submitted = prop(row, 'Submitted At', 'date').date?.start;
  if (label !== 'NYC' && label !== 'France') throw new Error(`Response ${row.id} has no known event.`);
  if (answer !== 'Attending' && answer !== 'Declined' && answer !== 'Partial') {
    throw new Error(`Response ${row.id} has no known status.`);
  }
  if (!submitted) throw new Error(`Response ${row.id} has no "Submitted At".`);
  const guestIds = relation(row, 'Guest');
  if (!guestIds.length) throw new Error(`Response ${row.id} is not linked to any guest.`);

  const { eventsAttending, attendance, ...details } = JSON.parse(text(row, 'Details') || '{}') as {
    eventsAttending?: string[];
    attendance?: { guestId: string; attending: boolean }[];
  } & Record<string, unknown>;

  return {
    wedding: label === 'NYC' ? 'nyc' : 'france',
    status: answer,
    submittedAt: new Date(submitted).toISOString(),
    guestIds,
    guestsAttending: text(row, 'Guests Attending'),
    dietary: textOrNull(row, 'Dietary Needs'),
    message: textOrNull(row, 'Message'),
    details,
    eventIds: [...new Set(eventsAttending ?? [])],
    ...(attendance?.length && {
      attendanceById: Object.fromEntries(attendance.map((entry) => [entry.guestId, entry.attending])),
    }),
  };
}

/** Two payloads with the same key say the same thing, whatever Notion's own timestamps are. */
export function payloadKey(payload: unknown): string {
  if ((payload as { object?: string }).object !== 'page') return canonical(payload);
  const content = readResponse(payload as NotionRow);
  return canonical({ ...content, guestIds: [...content.guestIds].sort(), eventIds: [...content.eventIds].sort() });
}

export interface MappedAnswer {
  guestId: string;
  wedding: Wedding;
  attending: boolean;
  answeredAt: Date;
  stayingFriday: boolean;
  stayingSaturday: boolean;
  /** The Notion response it came from, or the key of a `LinkReply`. */
  replyKey: string;
  /** From Events Attending links, not a reply. Never replaces anything from the new site. */
  linksOnly: boolean;
  /** From the corrections file. */
  corrected?: boolean;
  /** Events chosen. Empty when not attending. */
  eventIds: string[];
}

/**
 * Guests who are linked to events by hand, in a household with no response.
 * They get an answer from those links, under one made-up submission.
 */
export interface LinkReply {
  key: string;
  wedding: Wedding;
  guests: { id: string; name: string; eventIds: string[] }[];
  /** The whole household is linked, so nobody is left unanswered. */
  complete: boolean;
}

export interface Disagreement {
  kind: 'links only' | 'declined by hand' | 'events' | 'status' | 'nights' | 'not covered' | 'not invited' | 'shared response' | 'unknown event';
  guestId: string;
  wedding?: Wedding;
  message: string;
  /** Linked events that were not stored as chosen. */
  eventIds?: string[];
  /** Settled by the corrections file, so nobody has to look at it again. */
  settled?: boolean;
}

const WEDDING_NAME = { nyc: 'New York', france: 'France' } as const;

export function mapAnswers(data: NotionExport, householdOf: Map<string, string>) {
  const guests = new Map(rowsOf(data, 'Guest List').map((row) => [row.id, row]));
  const events = new Map(
    rowsOf(data, 'Event Catalog').map((row) => [
      row.id,
      { name: text(row, 'Event Name'), wedding: select(row, 'Wedding') === 'New York' ? 'nyc' : 'france' },
    ])
  );
  const responses = rowsOf(data, 'RSVP Responses')
    .map((row) => ({ row, content: readResponse(row) }))
    // Newest first; the ID settles a tie the same way every time.
    .sort((a, b) => b.content.submittedAt.localeCompare(a.content.submittedAt) || a.row.id.localeCompare(b.row.id));

  const answers: MappedAnswer[] = [];
  const disagreements: Disagreement[] = [];
  const linkReplies = new Map<string, LinkReply>();
  const fullName = (row: NotionRow) => `${text(row, 'First Name')} ${text(row, 'Last Name')}`;
  const eventNames = (ids: string[]) => ids.map((id) => events.get(id)?.name ?? id).sort().join(', ') || 'none';

  for (const { row, content } of responses) {
    const homes = new Set(content.guestIds.map((id) => householdOf.get(id)));
    if (homes.size > 1) {
      disagreements.push({
        kind: 'shared response', guestId: content.guestIds[0], wedding: content.wedding,
        message: `One response covers ${homes.size} separate households (response ${row.id}). Each guest keeps the answer it gives them.`,
      });
    }
  }

  for (const [guestId, guest] of guests) {
    const member = { id: guestId, normalizedName: normalize(fullName(guest)) };
    const invited = multi(guest, 'Event Invitations').map((name) => name.toLowerCase());
    const linked = relation(guest, 'Events Attending');
    const byWedding = new Map<Wedding, boolean>();

    for (const wedding of ['nyc', 'france'] as const) {
      const about = (kind: Disagreement['kind'], message: string, eventIds?: string[]) =>
        disagreements.push({ kind, guestId, wedding, message, ...(eventIds?.length && { eventIds }) });
      const own = responses.find(
        ({ content }) =>
          content.wedding === wedding &&
          (content.guestIds.includes(guestId) || content.attendanceById?.[guestId] !== undefined)
      );
      const household = responses.find(
        ({ content }) =>
          content.wedding === wedding &&
          content.guestIds.some((id) => householdOf.get(id) === householdOf.get(guestId))
      );
      if (household && household !== own) {
        const byName = memberAttendedResponse(household.content, member) ? 'is' : 'is not';
        about(
          'not covered',
          `Their household's latest ${WEDDING_NAME[wedding]} response (${household.content.submittedAt.slice(0, 10)}, ${household.content.status}) does not include them; ` +
            `their name ${byName} in its attendee list. ${own ? 'Kept their own older answer.' : 'Imported as not replied.'}`
        );
      }

      const linkedHere = linked.filter((id) => events.get(id)?.wedding === wedding);
      const friday = checked(guest, 'Staying Fri Night');
      const saturday = checked(guest, 'Staying Sat Night');
      if (!own) {
        if (household) {
          if (linkedHere.length) about('events', `Events Attending says ${eventNames(linkedHere)}. Not imported.`, linkedHere);
        } else if (linkedHere.length) {
          about('links only', `No response, but Events Attending lists: ${eventNames(linkedHere)}. Imported as attending those.`);
          if (!invited.includes(wedding)) about('not invited', `Linked to events but not invited to ${WEDDING_NAME[wedding]}. Answer imported.`);
          byWedding.set(wedding, true);
          const home = householdOf.get(guestId)!;
          const replyKey = stableId('events-attending', home, wedding);
          const reply = linkReplies.get(replyKey) ?? { key: replyKey, wedding, guests: [], complete: false };
          reply.guests.push({ id: guestId, name: fullName(guest), eventIds: [...linkedHere].sort() });
          reply.complete = reply.guests.length === [...householdOf.values()].filter((id) => id === home).length;
          linkReplies.set(replyKey, reply);
          answers.push({
            guestId, wedding, attending: true, answeredAt: new Date(data.exportedAt), replyKey, linksOnly: true, eventIds: linkedHere,
            stayingFriday: wedding === 'france' && friday, stayingSaturday: wedding === 'france' && saturday,
          });
          continue;
        }
        if (wedding === 'france' && (friday || saturday)) about('nights', 'A Staying night is ticked, but there is no France answer. Not imported.');
        continue;
      }

      const { content } = own;
      const attending = memberAttendedResponse(content, member);
      byWedding.set(wedding, attending);
      if (!invited.includes(wedding)) about('not invited', `Has a response but is not invited to ${WEDDING_NAME[wedding]}. Answer imported.`);

      const known = content.eventIds.filter((id) => events.get(id)?.wedding === wedding);
      if (known.length !== content.eventIds.length) {
        about('unknown event', `The response names ${content.eventIds.length - known.length} event(s) that are not in this wedding's catalog. Left out of their choices.`);
      }
      const chosen = attending ? known : [];
      if (attending && !chosen.length) about('events', 'Attending, but the response names no events.');
      if ([...chosen].sort().join() !== [...linkedHere].sort().join()) {
        about('events', `Response says ${eventNames(chosen)}. Events Attending says ${eventNames(linkedHere)}. Imported the response.`, linkedHere.filter((id) => !chosen.includes(id)));
      }

      const nights = { friday: false, saturday: false };
      if (wedding === 'france') {
        const { accommodation, stayingFriday, stayingSaturday } = content.details;
        const wantsRoom = attending && accommodation === 'yes';
        const recorded = typeof stayingFriday === 'boolean' || typeof stayingSaturday === 'boolean';
        if (wantsRoom && !recorded) {
          // Replies from before the form asked which nights. The tick boxes are all there is.
          nights.friday = friday;
          nights.saturday = saturday;
          about('nights', `Asked for a room before the form asked which nights. Imported the tick boxes: Friday ${friday ? 'yes' : 'no'}, Saturday ${saturday ? 'yes' : 'no'}.`);
        } else {
          nights.friday = wantsRoom && stayingFriday !== false;
          nights.saturday = wantsRoom && stayingSaturday !== false;
          if (nights.friday !== friday || nights.saturday !== saturday) {
            const say = (fri: boolean, sat: boolean) => `Friday ${fri ? 'yes' : 'no'}, Saturday ${sat ? 'yes' : 'no'}`;
            about('nights', `Response says ${say(nights.friday, nights.saturday)}. Tick boxes say ${say(friday, saturday)}. Imported the response.`);
          }
        }
      }

      answers.push({
        guestId, wedding, attending,
        answeredAt: new Date(content.submittedAt),
        stayingFriday: nights.friday, stayingSaturday: nights.saturday,
        replyKey: own.row.id, linksOnly: false, eventIds: chosen,
      });
    }

    // The same rule submitRSVP uses to write the RSVP column.
    const counted = [...byWedding].filter(([wedding]) => invited.includes(wedding)).map(([, attending]) => attending);
    const expected = !counted.length ? null : counted.every(Boolean) ? 'Attending' : counted.some(Boolean) ? 'Partial' : 'Declined';
    const actual = status(guest, 'RSVP');
    const answered = actual === 'Attending' || actual === 'Partial' || actual === 'Declined';
    const replied = answers.some((answer) => answer.guestId === guestId && !answer.linksOnly);
    if (actual === 'Declined' && !replied) {
      const outcome = expected
        ? 'They are also linked to events, so they were imported as attending. The two contradict each other.'
        : 'Imported as not replied.';
      disagreements.push({ kind: 'declined by hand', guestId, message: `Marked Declined in Notion, with no response. The old status is kept beside the answer. ${outcome}` });
    } else if (expected ? actual !== expected : answered) {
      disagreements.push({
        kind: 'status', guestId,
        message: `RSVP column says "${actual}", responses say ${expected ? `"${expected}"` : 'nothing yet'}. Imported the responses.`,
      });
    }
  }
  return { answers, disagreements, linkReplies: [...linkReplies.values()] };
}

/** The guest whose reply it was: named in the title, else the first one linked. */
export function responseSubmitter(data: NotionExport, row: NotionRow, content: ResponseContent): string {
  const title = normalize(text(row, 'Response').replace(/\s—\s(NYC|France)\s*$/, ''));
  const guests = new Map(rowsOf(data, 'Guest List').map((guest) => [guest.id, guest]));
  const named = content.guestIds.find((id) => {
    const guest = guests.get(id);
    if (!guest) return false;
    return [
      `${text(guest, 'First Name')} ${text(guest, 'Last Name')}`,
      text(guest, 'Name of Guest'),
      ...lines(guest, 'Also Known As'),
    ].some((name) => normalize(name) === title);
  });
  return named ?? content.guestIds[0];
}
