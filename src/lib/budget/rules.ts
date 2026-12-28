/**
 * Notion's budget has a few counting quirks. Each one is a switch, so the proof
 * can turn them all on and the budget can turn them off.
 */
export interface CountingRules {
  /**
   * Who still counts as "not answered".
   * - `notion-status`: Notion's single overall RSVP status at import. Someone who
   *   answered only for New York is not pending for France. It never changes after
   *   the import, so use it for the proof and never for live figures.
   * - `any-wedding`: the same idea worked out from today's answers.
   * - `per-wedding`: no answer yet for this wedding.
   */
  pending: 'notion-status' | 'any-wedding' | 'per-wedding';
  /** Notion adds up a day's core events, so a guest at two of them counts twice. */
  confirmed: 'sum-of-events' | 'each-guest-once';
  /**
   * Who a day's invited guests are. Notion uses only its `Days Invited` list, which
   * disagrees with the invitations for some guests. `invitation-decides` leaves out
   * guests listed on a day of a wedding they aren't invited to, and counts invited
   * guests with no day listed on every day that has a core event.
   */
  invited: 'listed-on-day' | 'invitation-decides';
  /** Notion counts the 🤖 test guests. */
  testGuests: 'count' | 'skip';
  /** New York's per-guest lines read deleted Notion columns, so they show nothing. */
  nycPerGuestLines: 'blank' | 'headcount';
  /**
   * Notion's projection charges for guests who haven't answered but leaves out the
   * room repayments they would make. `include-pending` adds their expected nights.
   * A judgement call rather than a mistake, so neither preset turns it on.
   */
  projectedHousing: 'confirmed-only' | 'include-pending';
}

/** Exactly what Notion shows. */
export const NOTION_RULES: Readonly<CountingRules> = {
  pending: 'notion-status',
  confirmed: 'sum-of-events',
  invited: 'listed-on-day',
  testGuests: 'count',
  nycPerGuestLines: 'blank',
  projectedHousing: 'confirmed-only',
};

/** Each wedding counted on its own, with Notion's mistakes corrected. */
export const PER_WEDDING_RULES: Readonly<CountingRules> = {
  pending: 'per-wedding',
  confirmed: 'each-guest-once',
  invited: 'invitation-decides',
  testGuests: 'skip',
  nycPerGuestLines: 'headcount',
  projectedHousing: 'confirmed-only',
};
