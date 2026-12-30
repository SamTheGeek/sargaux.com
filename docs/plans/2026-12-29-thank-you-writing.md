# Writing thank-yous

Planned December 29, 2026. A and B are built; C is not started. Three parts, each its own pull request:

- **A. Addresses move to the household.** Version 3.3.3.
- **B. The thank-you writer.** Version 3.4.0. Its cards need A's address and envelope name.
- **C. Checking addresses as they are typed.** Version 3.4.1. Needs A, not B.

## The stack

```
main ← #443 ← #445 ← #446 feature/prowl-rsvp-push (3.3.2)
                       ← A feature/household-address (3.3.3)
                           ← B feature/thank-you-writing (3.4.0)
                               ← C feature/address-check (3.4.1)
```

- Each pull request targets the branch below it. #446 already contains #445, #443 and `main`.
- #446 adds no migration, so A takes `0012`. **Once `0012` is on live it is fixed**: never edit or regenerate
  it, and put any change in a new migration.
- **Any other branch that adds a migration while A is open must sit on top of A.** The migrator skips, without
  saying so, a migration generated earlier than the last one applied.
- Both touch files #446 also changed: `package.json`, `package-lock.json`, `CLAUDE.md` and
  `tests/unit-specs.ts`. Building on top of it avoids those conflicts.
- After a merge below, let GitHub retarget the stack, then fetch. Don't rebase by hand.

## What Sam decided

| Question | Answer |
| --- | --- |
| Mailing address and envelope name | On the card |
| French | Margaux writes the note. The window stays in English, with a large "Write in French" banner |
| Each gift's "Thank-you note" field | Leave it as it is |
| Addresses | Belong to the household. One per guest was left over from Notion |
| When to migrate | While building A. The pull request may stay open for days, so that must be harmless |
| Checking addresses | Suggest a correction for mailing, but allow keeping it as typed |

---

# A. Addresses move to the household

## What moves

| Field | Now | After |
| --- | --- | --- |
| Mailing address, its map place, apartment | Guest | Household |
| Envelope lines | Guest, the same text copied to everyone | Household |
| Country, email, invitation title, other names | Guest | Guest. Country decides language and registry, and one household has two |

## The data today

Counted in the copy taken at the switch, December 29, leaving out removed and 🤖 guests. **Count again on live
before migrating.**

| Of 154 households | |
| --- | --- |
| One address, on some or all members | 128 |
| No address | 24 |
| **Two different addresses** | **2** |
| Different envelope lines within one household | 0 |
| The same apartment written two ways, such as "3" and "Apt 3" | 3 |
| Envelope lines missing from some members | 1 |

- **The two households with two addresses were settled on live on December 29**, after this count. Sam chose
  one address for each. If another appears, the migration stops and changes nothing. It never picks.
- **Six guests had their whole address in the apartment field**, exactly as in the Notion backup. They were
  moved to the address field on live on December 29, after this count. So 18 households have no address, not 24.
- **The three apartments written two ways were settled on live on December 29**, after this count.
- Four households have more than one envelope line: different people were named for each wedding, or a name was
  misprinted and a corrected line added. **The first line is the one to write on new mail**; the rest are kept
  because people type what was printed to log in. The migration must keep their order.
- Some people who shared an envelope now have households of their own, but still carry the shared line for
  logging in. The new split does this right, but these were split before it existed. **List every household whose
  first line doesn't match its members**, and let Sam approve a new first line for each.

## The migration

`0012` runs on live **while A is being built**, days before it merges. Until then the site keeps running the
old code, so `0012` must change nothing that code can see, and nothing edited meanwhile may be lost.

**What `0012` does**

1. Adds `mailing_address`, `mailing_place`, `apartment` and `envelope_names` to `households`. The old code
   names the columns it reads, so it doesn't notice.
2. Fills them from the members. No guest row changes.
3. Adds two temporary triggers that keep the two copies the same, in both directions:
   - An address, apartment or envelope line edited on a guest is copied to the household and its members.
   - One edited on a household is copied to its members.
   - A guest who moves household takes the new one's values. First, a household with no address gets the one
     they came from, and any envelope line it lacks is added, so nobody loses a line they log in with.
   - The new code decides for itself what moves. It turns that last rule off for its own transaction with
     `set_config('sargaux.moves_addresses', 'on', true)`, in `src/lib/store/changes.ts` and
     `src/lib/import/apply.ts`.

It removes, renames and restricts nothing, and leaves `viewer_guests` alone. It is one transaction, so it
happens completely or not at all.

**Why this is safe for as long as the pull request is open**

| Situation | What happens |
| --- | --- |
| Someone edits an address in `/admin` or through Claude before A merges | The household gets it too. Nothing to re-run at merge |
| A household is split or merged before A merges | Both sides have the right values |
| A merges | The new code finds current data at once, with no gap during the deploy |
| A is rolled back after merging | The old code finds current data on the guests, including edits made since |
| #446's Notion importer is run after `0012` | It reports differences for guests whose own columns were blank, because their household's address was copied to them. Use A's importer, which compares households |
| A is never merged | Drop the triggers and columns. Guests were never dependent on them |
| #443, #445 or #446 merge first | None of them reads or writes these columns |

One visible difference: editing one person's address in the old screen now changes it for their whole
household. That is what we want, but History shows only the edit that was made. The copies don't change
`updated_at`, so they can't cause "someone else edited this" errors.

**How the first fill works**

- Blank values are ignored. Members who agree give the household their value. Two different values stop the
  migration with household IDs only, never a name or address.
- The map place is taken only from a guest whose place matches the address, and left blank otherwise. Someone
  whose address was edited still has the old place.
- Removed guests are used only when a household has nobody else.
- No guest data is written in the migration file, since the repo is public.

**Afterwards, the next free number** (`0013` went to the address check), in a small pull request once A has been live for a week and a nightly backup has been
restored and checked: points `viewer_guests` at the household with `create or replace`, which keeps the
parents' access, then drops the triggers and the four guest columns. This can't be undone, so it waits for
Sam's OK. How to make it:

- `src/db/schema.ts` and the snapshot for `0012` **already leave out** the four guest columns, so
  `npm run db:generate` finds nothing to do. Use `npx drizzle-kit generate --custom` and write the SQL by hand.
- In order: recreate `viewer_guests` reading `households` (and in `schema.ts`), drop the four triggers and four
  functions named in `0012`, then drop the columns. Run `scripts/sql/viewer-role.sql` again afterwards.
- Remove both `set_config` lines above, which nothing reads any more.
- Keep `household-address-migration-db.spec.ts`: it builds its own database that stops at `0012`.

## Splitting and merging

**The first envelope line is the one for new mail.** Any others are old lines, kept only so people can still log
in with what was printed. The household page labels them "On new envelopes" and "Also works for logging in".

**Working out a line** from the people in a household uses the rules the printed invitations used
(`envelopeNameForPages`), moved into `src/lib/envelope-line.ts` so the site and the scripts share one copy. It
leaves out removed people.

**Splitting**

- **Both households get a newly worked-out first line**: the people who stayed, and the people who left.
- Both keep the old lines below it for logging in.
- The preview shows both new lines, and each can be edited before confirming.
- The new household gets a copy of the address. The preview says to check it.

**Merging** opens a dialog:

| Left: the lines they have now | Right: worked out again |
| --- | --- |
| ○ The first household's line | ● The line for everyone together |
| ○ The second household's line | |

- **Any of the three can be picked.** The new one is picked to start with, since it is the only one sure to name
  everyone. On a phone the choices stack, in the same order.
- The picked line becomes the first. The others are kept for logging in.
- Lines that are the same appear once. A household with no line shows none.
- If the addresses differ, the same dialog asks which to keep, with nothing picked to start with. If only one
  household has an address, it is used.
- The existing warnings, such as someone who hasn't replied, are in the dialog too.

**Claude and ChatGPT** follow the same rules. `split_household` shows both new lines in its preview.
`merge_households` returns the three lines and takes the chosen one with the code; with none chosen it uses the
new one. Two different addresses must be chosen between, never assumed: the
preview shows them only then, and hides them once one is chosen.

- Undoing a split or merge puts the lines and addresses back too.
- Adding, removing or renaming someone doesn't change the line by itself, because many were edited by hand. The
  household page offers **Work it out again**.

## What changes in the code

| Area | Change |
| --- | --- |
| `src/db/schema.ts`, `drizzle/` | The columns and triggers. Drizzle doesn't generate triggers, so they are written by hand in `0012` |
| `src/lib/store/snapshot.ts` | Envelope lines come from the household. `GuestRecord` keeps its shape, so login doesn't change and Notion still matches |
| `src/lib/store/records.ts`, `actions.ts` | Editing on households; split and merge as above. Both take the chosen lines and address as input, and check them again when confirmed. Undoing an old guest address edit is refused with a clear message |
| `src/lib/admin/tables.ts`, `record-preview.ts` | The fields move to the household page. Changing envelope lines still asks first, since people log in with them. A guest's page shows the address with a link to edit it |
| `src/lib/mcp/people.ts`, `viewer-tools.ts` | Address and envelope lines read from the household. The answers keep their shape |
| `src/lib/mcp/change-tools.ts` | `edit_guest` loses envelope lines and address; they are changed on the household. Envelope lines still take two calls |
| `src/lib/envelope-line.ts` (new) | Works out a line from a household's members. `scripts/lib/envelope-csv.mjs` uses it too |
| `src/pages/admin/households/`, `src/scripts/admin-screens.ts` | The merge dialog, the two editable lines when splitting, and **Work it out again** |
| `src/lib/import/` | Writes the household, and reports members who disagree |
| `scripts/lib/copy-back.ts` | **Rollback:** Notion keeps these per person, so each household's value is written to every member |
| `CLAUDE.md`, `docs/rollback-to-notion.md` | Where addresses live now |

The MCP server's login can already edit households, which the triggers need. No role script has to run again.

## Tests

- Migration, starting from the old shape: agreeing, partly blank, blank, only removed guests, and conflicting
  households. A conflict changes nothing.
- **The old code on the new database**: check out #446, run its whole database suite against a database at
  `0012`, and it passes unchanged.
- Triggers: an edit on a guest, on a household, on several guests at once, clearing a value, splitting,
  merging, and undoing each. The two copies always match, and `updated_at` stays put. Also as the MCP login.
- A rehearsal on a fresh copy of the live data: time it, and compare every guest before and after.
- Login by envelope line works for every member, before and after a split and a merge. Extend
  `store-actions-db`; the matching rules stay in `envelope-login-unit`.
- Splitting: both first lines are worked out again, the old lines still log everyone in, and undo restores them.
- Merging: each of the three choices ends up first and the others still log in; identical and missing lines;
  different addresses need a choice; undo. In the browser: the dialog by keyboard, on a phone, and with axe.
- Working out a line: one person, one surname, several surnames, an unnamed +1, and a removed person.
- Copying back gives every member the household's address and lines. `copy-back-unit` already fails until the
  new columns are covered.
- `viewers-db`, `mcp-db` and `db-roles-db`: parents see the same as before, and addresses stay hidden in
  history and previews.
- `scripts/compare-backends.ts` over every real guest still agrees on login names.

## Release A

**While building**

1. Count conflicts on live again. All known ones are settled.
2. Rehearse on a copy, then run `0012` on the test database.
3. Run `0012` on live. It should take under a second. Check that the two copies match, that an envelope line
   still logs in, and that `/admin` and the parents' view look the same.

**When it merges, whenever that is**

4. Merge #443, #445 and #446, then A. Nothing to run.
5. Check that the copies still match, log in with an envelope line, and open a household.

---

# B. The thank-you writer

## Goal

Make `/admin/gifts` a place to write thank-yous one after another: open the first, write the card, press
**Mark sent**, and the next one is there.

## What is wrong today

- The list groups people by their household **now**. Splitting a household after the wedding turns one
  thank-you into two.
- It lists names and gift titles only. What the gift was, what the guest wrote with it, and whether they
  are invited to France are on other pages.
- "Mark sent" reloads the page and closes the list, so every card means finding your place again.

## The list

One row per household, still split into New York and France, open by default:

```
New York thank-yous to send (53)                          [ Start writing ]
  Ada & Ben Quill                                          Came
  Copper pan, from Ada and Ben · received Nov 2                 [ Open ]
  Cleo Marsh                                               Didn't come
  Check · no date                                               [ Open ]
```

- Shows everyone in the household who came or gave a gift. Someone who did neither is left out.
- **Start writing** opens the first. Choosing a row opens that one.
- Order: gifts first, the longest-waiting first, then gifts with no received date, then people who came
  without a gift, by surname. About half the gifts have no received date.

## The writing window

A `<dialog>`, like the confirmation window `/admin` already has.

```
┌───────────────────────────────────────────────┬──────────────────────────┐
│ 3 of 53 · New York                    [Close] │ To get you started       │
│                                               │                          │
│ ▓▓▓▓▓▓▓▓▓▓▓ WRITE IN FRENCH ▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓ │                          │
│ Ada & Ben Quill                               │ 1. Greeting              │
│ Came: Ada, Ben                                │ 2. Name the gift         │
│                                               │ 3. How you'll use it     │
│ Copper pan                                    │ 4. A moment from the day │
│ From Ada and Ben. Received November 2.        │ 5. Looking ahead         │
│ They wrote: "For many Sunday dinners"         │ 6. Sign off              │
│                                               │                          │
│ France: Ada is invited, no reply yet.         │ "We've already used the  │
│         Ben is not invited.                   │  copper pan for…"        │
│                                               │                          │
│ Envelope: Ada & Ben Quill             [Copy]  │                          │
│ 1 Invented Street, Apt 2                      │                          │
│                                               │                          │
│ [Previous]  [Skip]        [Mark sent]         │                          │
└───────────────────────────────────────────────┴──────────────────────────┘
```

- **Gifts** show the name, giver, amount, where it came from, received date, what the guest wrote, and our
  notes. A gift from several households says who else gave it, and appears on each of their cards.
- **France** is shown per person when they differ: invited and coming, not coming or no reply; or not
  invited. A withdrawn invitation counts as not invited.
- **Envelope name and address** are at the bottom, for when the note is finished. If there are two envelope
  lines, the first is shown, with the others smaller below it. With no address (1 of the 53
  households that came to New York), it says so and links to the household to add one.
- After a split, they come from the household everyone came in, while anyone on the card still lives there.
  Otherwise they come from the first person's household now.
- **"Write in French"** is a large banner at the top when a gift on the card is marked French, or when no
  gift says and someone on the card has France as their country. A gift marked English wins over the country.
  Canada doesn't count: unlike the website, a note there is in English unless its gift says French.
  Everything else in the window, suggestions included, stays in English.
- **Mark sent** saves, then shows the next card without reloading. "Marked sent. Undo" stays in the
  window. **Skip** changes nothing; skipped cards come round again at the end.
- After the last one: "All written", and how many were skipped.
- Errors appear **inside** the window. The page's own error box is hidden behind it.
- Closing removes the finished rows and updates the counts.

### Suggestions

To the right of the card on wide screens. On smaller ones, a closed "To get you started" section below it.

They change with the card, using fixed rules and no AI:

| Situation | Suggestion |
| --- | --- |
| A thing | Name it, and say where it is or how you use it |
| Money or a check | Say what it is going towards. Never the amount |
| Several gifts | Name each one |
| Came, no gift | Thank them for being there, with one moment from the day |
| Gave, didn't come | Say they were missed |
| Everyone on the card is invited to France, and nobody has declined | "We can't wait to see you in France" |
| **Anyone on the card isn't invited to France** | Leave France out, with a reminder saying who isn't invited |

They are prompts and example openings, not a finished letter, and only in English. There is nowhere to type.

## Finding the household that came

Use the household each person was in **when that wedding ended**, not the one they are in now.

Every split and merge is in `audit_log` with the household before and after. For each guest, take the
`before` of their first household change after the wedding's last event; with none, use today's household.
Nothing new is stored, and it covers splits already made.

- **Before a wedding is over**, today's household is used, so France gifts arriving now are unaffected.
- **Merges work the same way**: two households that came separately stay two cards.
- **Splits made in Notion before the move aren't in the log.** In the copy taken at the switch, on
  December 29, no New York reply covered two households, so none appear to be affected.
- **Rejected: grouping by RSVP reply.** Two households have members whose answers were corrected one at a
  time, so it would wrongly divide them.

"Came" means they said yes. The site has no record of who turned up.

## Changes

| File | Change |
| --- | --- |
| `src/lib/admin/thanks.ts` (new) | Builds the cards: household at the time, who came, gifts, France, language, envelope and address, order. `thanksByHousehold` moves here from `budget.ts` |
| `src/lib/admin/thank-you-ideas.ts` (new) | The suggestion rules, as a plain function |
| `src/components/admin/ThankYouWriter.astro` (new) | The window, with every card already in the page |
| `src/scripts/admin-thanks.ts` (new) | Opening, next, skip, previous, mark sent, undo |
| `src/scripts/admin-screens.ts` | Share the undo and error wording instead of copying it |
| `src/pages/admin/gifts.astro`, `src/styles/admin.css` | The new list and layout |
| `src/pages/admin/index.astro` | Uses the same grouping, so its "households to thank" agrees |

**B has no migration and no new endpoint.** The "Thank-you note" field on each gift stays as it is. Marking sent uses the existing `update-each` call, one undoable change
per card, covering everyone on it who is still to thank. If the other person changed one of those guests
meanwhile, the existing check refuses it and offers a reload.

After **Undo**, the page reloads and reopens the same card, because the saved row has a new `updatedAt`.

## Tests

- `admin-thanks-db.spec.ts`: a household split after the wedding is one card, and marking it covers both
  sides; split before it, two cards; split then undone, one; merged after, two. Also shared gifts, a giver
  who didn't come, a card already half sent, staff and 🤖 guests
  left out, the address after a split, a missing address, and the order.
- `admin-thanks-unit.spec.ts` (add to `UNIT_SPECS`): each suggestion rule, above all that France is never
  suggested when someone on the card isn't invited, and an amount never appears.
  Also the French banner: gift French, gift English with a French guest, no language with a French guest,
  mixed, and Canada.
- `admin-screens-db.spec.ts`: the page shows the cards, and the dashboard count matches. A guest's note
  containing HTML shows as text.
- By hand, with invented guests: keyboard only, a screen reader's focus on each new card, phone width,
  dark mode, and a refused save.

---

# C. Checking addresses as they are typed

## Recommended: Google Address Validation, on the server

| | Free | Covers | Verdict |
| --- | --- | --- | --- |
| [Google](https://developers.google.com/maps/documentation/address-validation/coverage) | [5,000 checks a month](https://developers.google.com/maps/billing-and-pricing/pricing) | US with USPS data, France, UK, Canada, Belgium and about 35 more | **Use this.** One service for every address we have |
| [USPS](https://developers.usps.com/addressesv3) | Yes | US only | Its [terms](https://developers.usps.com/terms-and-conditions) forbid using it to create an address list |
| [French address database](https://data.geopf.fr/geocodage/search) | Yes, no key | France only | Good, but a second service to maintain. Keep in mind if Google is poor for France |
| Smarty | 42-day trial | | Not free after that |

- Google needs a billing account even for free use. **Cap it at 150 checks a day** in Google Cloud, so it can
  never cost anything. The site already uses a Google Maps key for the New York page; this gets its own,
  limited to this one API and stored in Netlify as `GOOGLE_ADDRESS_KEY`.
- **Privacy:** it sends the address to Google, which may share it with USPS. Send the address only, never a
  name. Notion's address field used Google too.
- **Storing results:** Google allows keeping a corrected address once a person has confirmed it. So nothing is
  ever corrected silently, and the unconfirmed suggestion isn't saved or logged.
- Google also requires its name beside the suggestion, and forbids made-up US addresses. Tests use a stand-in
  and never call it.

## How it works

On the household page, saving a changed address checks it first:

| Result | What they see |
| --- | --- |
| Fine as typed | It saves |
| A correction | Typed and suggested, side by side, with the difference marked: **Use suggested** or **Keep as typed** |
| Apartment missing or not recognized | "This building has apartments. Is one missing?" **Add it** or **Save anyway** |
| Not found | "We couldn't find this address." **Edit** or **Save anyway** |
| Google is down, slow (3 seconds) or over the cap | It saves, and says the address wasn't checked |

- **Keep as typed always works**, and is remembered with the address, so the same one isn't questioned again.
  A small `address_checked` column on `households` holds "confirmed", "kept as typed" or blank.
- PO boxes and French hamlets are where it is most often wrong, and we have both.
- Address stays one text field plus apartment. The suggestion fills both.
- Only in `/admin`. Claude and ChatGPT save as they do now, marked as not checked.
- The existing addresses aren't sent in bulk. **Check address** on a household does one at a time.

## Country

`country` on a guest decides their language and registry, **not where their post goes**. Several people live in
one country and are treated as from another, which looks deliberate. So the mailing country stays at the end of
the address, and a missing one is asked for. `country` becomes a fixed list, so a typo can't change someone's
registry.

---

# Order of work

1. **A**, on `feature/household-address` from #446. `0012` goes to live during this step.
2. **B**, on top of A: grouping and cards with their tests, then the list and window, then suggestions.
3. **C**, on top of B.
4. A week after A is live: a migration, which drops the triggers and old guest columns.

## Still for Sam

- Addresses he is collecting himself. The other address problems found on December 29 are fixed on live.
- A Google Cloud billing account and key, for C.
- The go-ahead for the migration that drops the old columns.
