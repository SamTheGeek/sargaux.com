# Seating Chart

**Date written:** 2026-12-28
**Status:** Stub. Not scheduled; start after the
[move to Postgres](2026-12-28-notion-to-postgres.md) is finished

## Goal

Let Sam and Margaux seat guests for the France wedding from `/admin`, using live RSVPs instead of a
separate list.

## Already in place after the migration

- Tables `seating_tables` and `seats`, with the 6 rows from Notion's Seating Chart imported. No guests
  were linked to them.
- Who is attending each event, households, children and babies, and dietary notes.
- Passkey sign-in, history and undo.

## First version

- One chart per event, starting with Saturday dinner.
- Add, name, resize and move tables. Set the number of seats at each.
- Assign guests by drag and drop, **and** by a plain menu that works on a phone and with a keyboard.
- An "unseated" list that fills itself from RSVPs.
- Warnings: table over capacity, guest seated twice, seated guest who has since declined, was reset or
  was disabled. Warn, and never remove anyone silently.
- Move a whole household at once.
- Print view and CSV: by table, and alphabetical for the door.

## Later, if wanted

- Keep-together and keep-apart notes.
- Dietary summary per table for the caterer.
- MCP tools: "who is unseated?", "put this household at table 4". Same no-delete rule.
- Showing guests their own table on the site.

## Data still to decide

- Whether seats are numbered, or guests are only assigned to a table.
- Whether to keep several draft charts and mark one as final.

## Questions for Sam and Margaux

1. Which events need assigned seats: Saturday dinner only, or Friday and Sunday too?
2. What are the real table shapes, sizes and count? Notion's set-up page has template numbers (10
   tables of 8), which would not fit the guest list.
3. Do children sit with their parents or at their own table?
4. When does the venue need the final plan?

## Timing

France RSVPs close April 1, 2027 and the wedding is May 28–30. Building in **March** leaves April for
seating.

## Done when

- Every attending guest has a seat or appears as unseated, and the counts match the dashboard.
- Changing an RSVP updates the warnings without a manual step.
- Both of you have moved a guest on a phone.
