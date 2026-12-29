import { test, expect } from '@playwright/test';
import { memberAttendedResponse } from '../src/lib/rsvp-attendance';
import type { StoredAttendance } from '../src/lib/rsvp-attendance';
import { normalize } from '../src/lib/normalize';

/**
 * Unit-style tests for the single "did this member attend" decision, shared by
 * the ICS calendar, the Guest List write-back, the Events Attending relation,
 * and the split planner.
 *
 * Names here are synthetic. Real guest names live in Notion.
 *
 * The cases that matter are the ones where a member's *stored* name no longer
 * matches the name in the response — a maiden or married surname, a nickname
 * typed into the form, an unnamed plus-one. Every wrong answer here is written
 * back to Notion.
 */

function member(name: string, id = `guest-${normalize(name).replace(/\s+/g, '-')}`) {
  return { id, name, normalizedName: normalize(name) };
}

const odile = member('Odile Fournel');
const theo = member('Théo Fournel');

function response(overrides: Partial<StoredAttendance>): StoredAttendance {
  return {
    status: 'Attending',
    guestIds: [odile.id, theo.id],
    guestsAttending: 'Odile Fournel, Théo Fournel',
    ...overrides,
  };
}

test.describe('memberAttendedResponse — recorded attendance', () => {
  test('an explicit true wins over a Declined status', () => {
    expect(
      memberAttendedResponse(
        response({ status: 'Declined', guestsAttending: '', attendanceById: { [odile.id]: true } }),
        odile
      )
    ).toBe(true);
  });

  test('an explicit false wins over an Attending status and a matching name', () => {
    expect(
      memberAttendedResponse(
        response({ attendanceById: { [odile.id]: false } }),
        odile
      )
    ).toBe(false);
  });

  test('a member missing from the recorded map falls through to Status', () => {
    expect(
      memberAttendedResponse(response({ attendanceById: { [theo.id]: false } }), odile)
    ).toBe(true);
  });
});

test.describe('memberAttendedResponse — Status against the relation', () => {
  test('Attending settles a member on the relation without reading names', () => {
    // Her Guest List surname has changed since she replied.
    const renamed = member('Odile Lacombe', odile.id);
    expect(memberAttendedResponse(response({}), renamed)).toBe(true);
  });

  test('Declined settles a member on the relation even if still named', () => {
    expect(
      memberAttendedResponse(
        response({ status: 'Declined', guestsAttending: 'Odile Fournel' }),
        odile
      )
    ).toBe(false);
  });

  test('Partial falls through to the attendee names', () => {
    expect(
      memberAttendedResponse(
        response({ status: 'Partial', guestsAttending: 'Théo Fournel' }),
        odile
      )
    ).toBe(false);
    expect(
      memberAttendedResponse(
        response({ status: 'Partial', guestsAttending: 'Théo Fournel' }),
        theo
      )
    ).toBe(true);
  });

  test('a Partial row still cannot resolve a renamed member', () => {
    // The one gap names cannot close, and why the recorded map exists.
    const renamed = member('Odile Lacombe', odile.id);
    expect(
      memberAttendedResponse(
        response({ status: 'Partial', guestsAttending: 'Odile Fournel' }),
        renamed
      )
    ).toBe(false);
  });

  test('form pre-fill: a renamed member with recorded attendance stays checked', () => {
    // The RSVP form pre-fills each toggle through this function. A member
    // renamed since a Partial response must re-open as attending when the
    // recorded map says so — name matching alone would show them unchecked,
    // and an unrelated update (dietary edit, partner change) would then
    // silently persist a decline for them.
    const renamed = member('Odile Lacombe', odile.id);
    expect(
      memberAttendedResponse(
        response({
          status: 'Partial',
          guestsAttending: 'Odile Fournel',
          attendanceById: { [odile.id]: true, [theo.id]: false },
        }),
        renamed
      )
    ).toBe(true);
  });
});

test.describe('memberAttendedResponse — members off the relation', () => {
  test('Status is not applied to someone the response does not cover', () => {
    // A household can be wider than the party that submitted; an Attending
    // response must not sweep in a member it never asked.
    const cousin = member('Amandine Fournel');
    expect(memberAttendedResponse(response({}), cousin)).toBe(false);
  });

  test('but their name still counts if the response lists them', () => {
    const cousin = member('Amandine Fournel');
    expect(
      memberAttendedResponse(
        response({ guestsAttending: 'Odile Fournel, Amandine Fournel' }),
        cousin
      )
    ).toBe(true);
  });

  test('matches names through accents and casing', () => {
    expect(
      memberAttendedResponse(
        response({ guestIds: [], guestsAttending: 'theo fournel' }),
        theo
      )
    ).toBe(true);
  });
});
