import type { EventRecord } from '../types';
import { parseTime } from './calendar';

/**
 * Chronological order: date first, then parsed Start Time. Events without a
 * date sort last; same-date events without a parseable start time sort after
 * timed ones.
 */
export function compareEvents(
  a: Pick<EventRecord, 'date' | 'startTime'>,
  b: Pick<EventRecord, 'date' | 'startTime'>
): number {
  const dateA = a.date ?? '9999-12-31';
  const dateB = b.date ?? '9999-12-31';
  if (dateA !== dateB) return dateA < dateB ? -1 : 1;
  const timeA = a.startTime ? parseTime(a.startTime) : undefined;
  const timeB = b.startTime ? parseTime(b.startTime) : undefined;
  const minutesA = timeA ? timeA.hour * 60 + timeA.minute : Number.MAX_SAFE_INTEGER;
  const minutesB = timeB ? timeB.hour * 60 + timeB.minute : Number.MAX_SAFE_INTEGER;
  return minutesA - minutesB;
}
