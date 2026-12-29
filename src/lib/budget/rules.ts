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
   * Who a day's invited guests are. Everyone invited to a wedding is invited to every
   * day of it. Notion used a `Days Invited` list instead, which only the proof reads.
   */
  invited: 'listed-on-day' | 'whole-wedding';
  /** Notion counts the 🤖 test guests. */
  testGuests: 'count' | 'skip';
  /** New York's per-guest lines read deleted Notion columns, so they show nothing. */
  nycPerGuestLines: 'blank' | 'headcount';
  /**
   * Who pays us back for a room. Notion counts only guests with a night on record.
   * `expected` adds the nights we expect of guests who are coming but haven't said
   * which, and, in the projection, of guests who haven't answered.
   */
  housing: 'on-record' | 'expected';
}

/** Exactly what Notion shows. */
export const NOTION_RULES: Readonly<CountingRules> = {
  pending: 'notion-status',
  confirmed: 'sum-of-events',
  invited: 'listed-on-day',
  testGuests: 'count',
  nycPerGuestLines: 'blank',
  housing: 'on-record',
};

/** Each wedding counted on its own, with Notion's mistakes corrected. */
export const PER_WEDDING_RULES: Readonly<CountingRules> = {
  pending: 'per-wedding',
  confirmed: 'each-guest-once',
  invited: 'whole-wedding',
  testGuests: 'skip',
  nycPerGuestLines: 'headcount',
  housing: 'expected',
};
