/** Weddings that have taken place, so nobody can be newly invited to them. */
import { and, eq, isNull, max } from 'drizzle-orm';
import type { Executor } from '../../db/client';
import { events } from '../../db/schema';
import type { Wedding } from './contract';
import { InvalidChangeError } from './errors';

/** Over from the day after a wedding's last event. A cancelled event is hidden, and doesn't count. */
export async function weddingsOver(db: Executor, now = new Date()): Promise<Wedding[]> {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
  const last = await db.select({ wedding: events.wedding, date: max(events.date) }).from(events).where(and(isNull(events.removedAt), eq(events.showOnWebsite, true))).groupBy(events.wedding);
  return last.filter(({ date }) => date !== null && date < today).map(({ wedding }) => wedding);
}

/** An invitation to a wedding that has taken place can only be a mistake. */
export async function refuseOver(tx: Executor, weddings: Wedding[]): Promise<void> {
  if (weddings.length === 0) return;
  const over = (await weddingsOver(tx)).find((wedding) => weddings.includes(wedding));
  if (over) throw new InvalidChangeError(`The ${over === 'nyc' ? 'New York' : 'France'} wedding has taken place, so nobody can be invited to it.`);
}
