/** Where someone stands for one wedding. Shared, so an admin and a parent always hear the same. */
import { isPending, PER_WEDDING_RULES, type EventFacts, type GuestFacts, type Wedding } from '../budget';

export type Reply = 'not invited' | 'awaiting reply' | 'attending' | 'declined';

export function replyStatus(
  guest: Pick<GuestFacts, 'invited' | 'notionRsvpStatus' | 'replies' | 'eventIds'>,
  wedding: Wedding,
  events: ReadonlyMap<string, Pick<EventFacts, 'wedding'>>,
  saidYes: boolean
): Reply {
  if (!guest.invited[wedding]) return 'not invited';
  if (isPending(guest, wedding, events, PER_WEDDING_RULES.pending)) return 'awaiting reply';
  return saidYes || guest.eventIds.some((id) => events.get(id)?.wedding === wedding) ? 'attending' : 'declined';
}
