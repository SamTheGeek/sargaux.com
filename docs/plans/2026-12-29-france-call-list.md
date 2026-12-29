# France Call List

**Date written:** 2026-12-29
**Status:** Planned, not scheduled. Sam won't run it before February 2027. Start after the
[move to Postgres](2026-12-28-notion-to-postgres.md). Have it ready by mid-February, since France RSVPs
close on April 1.

## Goal

Get the list of people to call about their France RSVP from the new database, laid out like the
spreadsheets used for New York.

## The problem

`scripts/generate-rsvp-followup-france.mjs` reads Notion. After the switch, Notion stops changing, so
the script would still run and look right, but would list people who have since replied.

**Until this is built, don't use the old script after the switch.** Ask Claude or ChatGPT who hasn't
replied for France instead. `list_awaiting_reply` answers by household from the live data, and says who
has an email address.

## What to build

**Recommended: a download on `/admin/rsvps`.** Sam or Margaux signs in and downloads it. Nobody needs a
database login on a laptop, and there is no script to run.

The alternative is to point the script at Postgres. It keeps the exact Excel file, but needs a read-only
login to the live database in `.env.local`, and only Sam could run it.

Start with CSV. `exceljs` is a development dependency that isn't shipped with the site, and the colours
are the only thing CSV loses. Sorting already puts the people to call first.

## Keep from today's version

- One row per invited guest, with households kept together.
- Households with someone still to answer come first, then the most people outstanding, then by name.
- Three lists: Sam's side, Margaux's side, everyone else. A household goes to the side most of its
  members' groups point to. A tie, or no group, goes to everyone else (`bucketForHousehold`).
- Columns: household, household status, guest, RSVP, save-the-date status, last reply, dietary needs,
  message.
- Unnamed plus-ones get a row, so there is somewhere to write the name.

## Do differently

- **Take each answer from `rsvp_answers`,** through `loadPeople` in `src/lib/mcp/people.ts`, so the list
  and the headcounts can't disagree. The guessing from names and the name-mismatch warnings go away.
- **Leave out** staff (`is_staff`, such as the photographer), test guests, removed guests, and anyone
  whose invitation was withdrawn.
- **Use the household in the database.** There are no links to follow any more.
- **Add whether the household has an email address.** On December 29, 30 of the 90 households invited to
  France had none, and 29 of those hadn't replied. A reminder email can't reach them, so call them first.
- **Escape anything that starts like a formula** (`=`, `+`, `-`, `@`). Guests type names and messages.
- Send the download with `private, no-store`, like the rest of `/admin`.

There are no phone numbers in the guest list. Adding a phone field is a separate choice for Sam.

## Tests

- Staff, test, removed, withdrawn and New York-only guests are left out.
- A household where one person has answered lists the other as outstanding, and sorts above finished ones.
- Mixed, tied and missing groups land on the right list.
- A message starting with `=` arrives as text.
- Without an admin session there is no download.
- Totals match `rsvp_summary` for France.

## Afterwards

- Delete `generate-rsvp-followup-{nyc,france}.mjs` and `lib/rsvp-followup.mjs`, and `exceljs` if nothing
  else uses it. After a rollback to Notion, take them from the `last-notion-release` tag.
- Update the follow-up export section and the sandboxed script list in `CLAUDE.md`.
