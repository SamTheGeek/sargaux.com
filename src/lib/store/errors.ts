import type { StaleChange } from './contract';

/** The data moved between a preview or page load and the change. Reload and try again. */
export class StaleChangeError extends Error implements StaleChange {
  override readonly name = 'StaleChangeError' as const;
  constructor(message = 'This has changed since you opened it. Reload and try again.') {
    super(message);
  }
}

/** The request itself can't be done. The message is written for a person. */
export class InvalidChangeError extends Error {
  override readonly name = 'InvalidChangeError' as const;
}

/** What a guest sees when their household changed while the RSVP form was open. */
export const HOUSEHOLD_CHANGED_MESSAGE =
  'Your invitation has changed since you opened this page. Please reload the page and send your RSVP again.';
