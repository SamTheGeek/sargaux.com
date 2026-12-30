/** Dates and money as the admin screens write them. */
import type { Currency } from '../budget/types';

/** A moment, in New York time. */
export const moment = (date: Date): string =>
  date.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' });

/** A stored `YYYY-MM-DD`, which has no time zone. */
export const day = (date: string): string =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

/** Today in New York, as `YYYY-MM-DD`. */
export const today = (now = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);

export const money = (cents: number, currency: Currency): string =>
  (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  });

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

export const withArticle = (noun: string): string => `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;

/** "Ada, Ben and Cleo" */
export const listed = (items: string[]): string => new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(items);
