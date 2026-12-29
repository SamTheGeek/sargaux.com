# Leave Notion: Postgres, `/admin`, passkeys and MCP

**Date written:** 2026-12-28 (third version, after verification)
**Status:** Building. Foundation done; the site still runs on Notion
**Version:** ships as **3.0.0**. `CLAUDE.md` reserves 3.0 for the France launch, so that becomes 4.0

## Goal

Move everything in Notion into our own system, with the site cut over on **Friday, January 1, 2027**
and the full admin area and MCP server finished on **January 2–3**:

- Guests, RSVPs, events, budget, vendors, payments, gifts, seating data and notes.
- Files, which move to the shared iCloud Drive folder instead of the site.
- An admin area at `/admin`, for Sam and Margaux only, with passkeys as the only way in.
- An MCP server, so Sam can do admin tasks from Claude and Margaux from ChatGPT.
- A documented way back to Notion that any future agent can follow.

The seating chart screen is separate: [2026-12-28-seating-chart.md](2026-12-28-seating-chart.md).

## Recommendation

Keep the site on Netlify and build `/admin` and the MCP server inside this Astro app. Put the data in
**Neon Postgres on its free plan**.

| | Per year |
|---|---|
| Notion Plus, 2 seats | $240 plus tax, now that the 30% discount is ending |
| **Neon Free + current Netlify plan** | **$0** |
| Neon Launch, if we outgrow Free | about $32 |

### What AWS would cost

Prices for `us-east-2`, checked 2026-12-28. Yearly figures assume no new-customer credits.

| AWS option | Per year | Notes |
|---|---|---|
| **Aurora DSQL** | **about $0** | 100,000 DPUs and 1 GB free each month, then $8 per million DPUs and $0.33/GB-month. Sleeps when idle |
| Self-run Postgres on the smallest Lightsail server | $60 | We would patch, secure and back it up ourselves |
| RDS Postgres, `db.t4g.micro`, 20 GB | **$168, or $212 with a public address** | Netlify connects from outside AWS, so it needs the address |
| Lightsail managed database | $180 | The $15/month plan has no encryption |
| Aurora Serverless v2 | $526 if always awake, plus storage | Can sleep, but takes about 15 seconds to wake |

**A normal small AWS database barely beats Notion. DSQL is the only AWS option worth considering**,
and it also costs about $0. Neon is still the better fit:

- DSQL signs in with AWS credentials, which Netlify would have to hold. This project deliberately
  keeps no AWS keys anywhere.
- DSQL is not quite standard Postgres: no array columns, one schema change per transaction, fixed
  transaction rules. Tests would run on something different from production.
- Neon is ordinary Postgres, so tests, backups and any later move stay simple.

### Does it fit in Neon's free plan?

**Yes, with a one-hour guest cache.** Based on Netlify's figures for December 1–28:

| Limit, per project per month | Free | What we expect |
|---|---|---|
| Time awake, at the smallest size | 400 hours (100 CU-hours) | About 60–120 hours |
| Data stored | 1 GB | Well under 50 MB |
| Data sent out | 5 GB | Under 1 GB |

- Time awake is the only tight one. Neon sleeps 5 minutes after its last query.
- All four of Sam's sites together made about 15,000 function calls, or 22 an hour. If every one woke
  the database it would be awake about 84% of the time, which is **over** the limit.
- They will not. Most are photos, calendars (stored in Blobs) and cached pages. The guest list is the
  main database read. Refreshing it at most once an hour costs at most 62 awake hours a month.
- Today's cache lasts 15 minutes because people edit Notion directly. With our own backend every edit
  clears the cache, so an hour is safe and changes still show at once.
- **Tests and previews use a second free project** with its own allowance, so they cannot use up the
  live one.
- Set the maximum size to 0.25 CU, or a busy moment can use hours up to 8 times faster.

**If a limit is reached, the database stops until the next month.** So check usage weekly, and
**move to Launch for March through May** if use passes 60% or before the RSVP rush. It has no minimum
fee, and even running nonstop at the smallest size costs about $20 a month.

Neon Free keeps only 6 hours of restore history, so we take our own nightly backups.

### Craft instead of a custom backend

Considered on December 28 and **rejected as the backend**. Craft has a real API and works with Claude
and ChatGPT, but:

- The free plan is **one person, 1,500 blocks and no shared spaces**. We have about 560 rows plus the
  text of 243 pages, and Margaux needs her own access.
- It would replace Notion with another notes app: no transactions, no per-person permissions for the
  website, and no way to block deletes while allowing edits.
- Craft limits API use to 50 requests per 10 seconds per address.
- Budget formulas, household splits and RSVP resets would still need custom code.

It remains a good place for free-form planning notes, if you want one.

## Verified on December 28

| Question | Answer |
|---|---|
| Notion billing | Switched to monthly, effective January 2: **$26.13 a month with tax**. Cancel before then to avoid it |
| Notion access | The site's integration can now read the whole "Smargs Wedding" tree |
| Going back to Notion | Upgrading again takes effect, and charges, immediately |
| Netlify plan | Legacy Free, not credit-based: 300 build minutes and 125,000 function calls a month |
| Build minutes | 147 of 300 used in December, about 1¼ minutes per deploy. Resets January 1 |
| Function region | `us-east-2`, so Neon goes in AWS `us-east-2` |
| Netlify Blobs | Holds the cached guest list and calendars. **Shared by previews and production** |
| iCloud Drive | Wedding Docs exists, is shared, and now holds all 50 files worth keeping |
| Neon Free | Also limits outgoing data to 5 GB a month and keeps one manual snapshot |
| ChatGPT | Margaux has ChatGPT Go. Sam confirms custom MCP servers work on every plan, including Free |

**What this changed:**

- Previews must use their own Blobs store names. Otherwise a preview's invented guests could replace
  the live site's cached guest list or calendars.
- Notion's own export follows filtered views, so `scripts/export-notion.mjs` makes the full copy.
- Push to GitHub in batches, not per commit, to stay inside the build minutes.

## What has to move

| In Notion | Rows | Goes to |
|---|---|---|
| Guest List | 290 | Guests, Households |
| RSVP Responses | 98 (61 NYC, 37 France) | RSVPs |
| Event Catalog and Wedding Timeline | 8 events, 5 days | Events |
| Expenses | 44 France, 14 New York | Budget |
| Wedding Budget and Budget Overview | 17 categories, 2 totals | Budget |
| Vendors and Payments | 3 and 3 | Budget |
| Wedding Estimate (December 2025) | 35 | Nowhere: replaced by the budget. Its 10 files stay in Wedding Docs |
| Schedule & Tasks | 34 | Nowhere: no longer used (decided December 29) |
| Wedding Day Itinerary | 5 | Nowhere: the Itinerary page replaced it |
| Registry Gifts & Thank-You Notes | 45 | Gifts |
| Seating Chart | 6, no guests linked | Nowhere yet: the empty database tables wait for the seating project |
| Venue Comparisons | 1 | Planning pages |
| Planning pages | 11, plus Itinerary, Parental Input and sub-pages | Planning pages |

Easy to miss: **7 guest pages have notes typed in the page itself**, and several expense
rows do too. All of it goes into the new notes column. Private pages are ignored.

### Files live in iCloud Drive

**We build no uploads and store no files.** They go in the iCloud Drive folder Sam and Margaux already
share, **Wedding Docs**. The admin area only records where each one is.

Notion holds 68 files, 59 without duplicates. Compared by size on December 28:

| | Files | Do |
|---|---|---|
| Already in Wedding Docs, including the signed venue contract, venue quote, photographer's document and final invitations | 23 | Nothing to copy. Record the path |
| Missing from it | 27 (68 MB) | Copied in on December 28, as below |
| Template banners and sample pictures | 9 | Skip |

| Missing files | Goes in |
|---|---|
| Three caterer menus (3) | `2. Village de Sully Wedding/Food` |
| Ceremony and reception images (3) | `2. Village de Sully Wedding/Photos, videos and brochures/Decor Set Up` |
| NYC venue research and venue comparison: 1 menu PDF, 7 images (8) | `1. New York Event/Menu` and `1. New York Event/Images` |
| Stationery images (3) | `Design & Branding` |
| Website inspiration screenshots (10) | `Website/Notion inspiration` (new) |

**Copying rules.** Copy from the export, compare checksums afterwards, and never overwrite: if a name
is taken by a different file, add "(from Notion)". Nothing already in the folder is moved, renamed or
deleted. The folder is shared, so everything copied appears for Margaux too.

**Recording a file.** Each expense, vendor, payment, gift, event or planning page
can have any number of file entries, each with:

- a **name**, such as "Signed venue contract";
- the **path** inside Wedding Docs, with a Copy button. The importer fills this in;
- an optional **iCloud link**, pasted in, which opens the file from any device.

**What this means day to day:**

- To add a file, save it in Wedding Docs, then paste its path or link in `/admin`.
- Moving or renaming a file makes its recorded path wrong. A local, read-only script,
  `scripts/check-file-links.mjs`, lists paths that no longer exist.
- Create links for named people only, never "anyone with the link". Contracts hold private details.
- Claude and ChatGPT see a file's name, path and link through MCP, never its contents.
- **iCloud syncs; it is not a backup.** A deletion by either person deletes it for both, and is only
  recoverable for about 30 days. The nightly backup covers the database, not these files, so copy the
  folder (about 470 MB) to an external drive every month or so.

## Design

### Data

Drizzle for schema and migrations, with the ordinary `pg` driver.

1. **Everything from Notion keeps its page ID as its primary key.** IDs are baked into calendar links,
   session cookies and stored event choices. **Anything created later gets a new UUID** from Postgres.
   Both have the same format, so no code needs to tell them apart.
2. **Import names exactly as stored.** No tidying.
3. **Store facts, calculate summaries.** RSVP status, headcounts and budget totals become queries.
4. **Login matching does not change:** `envelope-name.ts`, `nicknames.ts`, `guest-name.ts`.
5. **Nothing is really deleted.** Rows get a "removed" or "disabled" date, and every change records
   the old value.

| Area | Tables |
|---|---|
| Guests | `households`, `guests`, `events`, `days` |
| RSVPs | `rsvp_submissions` (append-only), `rsvp_answers` (one per guest per wedding), `rsvp_event_choices` |
| Budget | `budget_categories`, `expenses`, `vendors`, `payments`, `price_tiers` |
| Planning | `planning_pages`, `file_links`, `gifts`, `gift_guests`, `seating_tables`, `seats` |
| Email | `email_drafts`, `email_sends` |
| Access | `admins`, `passkeys`, `admin_sessions`, `oauth_clients`, `oauth_grants`, `oauth_tokens` |
| History | `audit_log`: before, after, who, and whether by website, Claude or ChatGPT |

**Every data object has a `notes` column.** That covers every table under Guests, RSVPs, Budget and
Planning, including price tiers, file entries and seats. Login, email-log and history tables do not have one.

- It is free text for the two of you, shown and editable on every admin screen and through MCP.
- The importer fills it with the text typed inside each Notion page, keeping headings, lists and links.
- A Notion column that is already called "Notes" is imported there too, under its own label, so
  nothing is overwritten.
- It is separate from what guests write. RSVP messages and dietary needs keep their own columns.
- **Notes are never shown to guests.** A test fails if a note reaches a guest page, email or calendar.
- Another test fails if a new data table is added without the column.

46 of the 98 responses predate per-guest attendance. The importer resolves them with the existing
`memberAttendedResponse` and lists any disagreement for Sam to decide.

### Guest actions

These work the same in `/admin` and through MCP. All can be undone.

**Reset an RSVP.** For one guest or a whole household, for one wedding.

- The guest counts as "not replied", the form opens blank, and the calendar feed empties.
- The budget counts them as "not answered yet" again.
- The old answer stays in history: a reset is a new entry, not a deletion.
- NYC RSVPs are closed, so a guest reset for NYC could not answer again. The tool says so first.

**Split a household.** Choose who moves out.

- Each person keeps their own answer, and each household then replies for itself.
- Both keep the printed envelope line, so everyone can still log in with it.
- A form that was already open for the old household is refused with a request to reload.

**Merge households.** Everyone keeps their answers, and the next RSVP covers all of them.

- Household-wide details, such as dietary notes and messages, use the most recent. Older ones stay in
  history.

**Must pass:** split the children out, both households RSVP differently, merge, RSVP together. Nobody's
answer may change except through their own form.

**Disable a guest.** Withdraws the invitation for one wedding or both, without deleting anything.

- They drop out of headcounts, the budget, exports, emails and the RSVP form, and their calendar feed
  empties.
- With no invitations left they cannot log in, which is how the site already treats an uninvited guest.
- Enabling them again restores everything, including the earlier answer.

### Budget

Notion's budget is a set of formulas that read the guest list. We rebuild them as tested code:

| Rule today | In the new system |
|---|---|
| Projected = confirmed + not yet answered, never below the contract minimum | Same |
| Confirmed-only cost | Same |
| Estimate: 75% attend; guests repay €75 a night; France residents stay 1.2 nights, others 2; beds capped at 92 Friday and 120 Saturday | Same, with the assumptions editable |
| Staff costs by headcount bracket, written into a formula | A small editable price table |
| Per housed guest, adult-only, child-only, excluded lines | Same |
| Vendor payments shared across that vendor's lines in proportion | Same |
| France in euros, New York in dollars | Kept separate, never added together |

**Proof:** before cutover, save every calculated value Notion shows. Each expense line, vendor and
category must match to the cent.

### Passkey sign-in

- The passkey prompt appears **only on `/admin`**. The homepage name login is unchanged and never
  mentions admin.
- **One sign-in covers both.** Signing in at `/admin` also signs you in to the guest site as yourself,
  by issuing the normal guest cookie. It does not work the other way: typing "Sam Gross" on the
  homepage never opens `/admin`.
- Library: SimpleWebAuthn. Face ID, Touch ID or a device PIN is always **required**.
- Admin sessions live in the database, last 30 days, and can be revoked. Adding a passkey, exporting
  data and connecting an AI app ask for the passkey again.
- `/admin` and its endpoints check the session themselves, are never cached, and never appear in
  `routeRules`.

**First sign-in.** A script Sam runs locally prints a one-time link for each of you, valid for 15
minutes, that can only add a passkey.

**Losing a device.** There is no password or email fallback, so set up two passkeys each: one that
syncs (iCloud Keychain or 1Password) and one somewhere else. Either of you can issue the other a new
one-time link. If both are locked out, Sam runs the script again.

**Previews.** A passkey belongs to one hostname, so `sargaux.com` passkeys do not work on
`…netlify.app`. Use one fixed preview address for admin testing with its own passkeys and invented
data. `localhost` works separately.

### MCP server

One address, `https://sargaux.com/mcp`, used by both Claude and ChatGPT.

- **Signing in:** the AI app opens a page on sargaux.com, you use your passkey, see what it may do,
  and approve. Each connection belongs to one person and can be revoked in `/admin`.
- **How it works:** OAuth with PKCE, supporting both client registration methods the two apps use
  (CIMD and DCR). Only the known Claude and ChatGPT return addresses are accepted. Access tokens are
  short-lived, refresh tokens are replaced on each use, and both are stored hashed.
- **Same code as `/admin`,** so validation, history and undo apply equally.

| Tools | What they do |
|---|---|
| Read | Find guests, RSVP summary, who has not replied, headcount by event, budget, gifts, notes, history |
| Guests and RSVPs | Edit a guest, record an RSVP, **reset an RSVP**, **split** or **merge households**, **disable** or re-enable a guest |
| Planning | Add or change expenses, payments, gifts, events and notes |
| **Bulk edit** | Change one field on many rows at once |
| **Guest email** | Draft, test and send through Resend |
| Undo | Reverse a change, or a whole bulk edit |

**Nothing can be deleted through MCP.** There is no delete tool, and the server connects with its own
database login that **has no permission to delete or empty any table, or to edit history**. Even a bug
or a tricked AI cannot get past that. Passkeys, admin access and full exports are not offered either.

**Changes with a wide effect need two steps.** The first call returns a preview and a code. Only that
code applies it, and only if nothing has changed since. This covers bulk edits, undo, resets, splits,
merges, disabling, recording an RSVP over an answer already on record, and a guest's name, login aliases,
email, and whether they are staff, a child or a baby. Bulk edits show every row and cannot touch names or
emails.

**An AI cannot write what guests read.** An event's words reach the RSVP pages, calendars and the automatic
confirmation email. Over MCP, an event guests can see only has its notes changed, and no event can be shown
or cancelled. Hidden events can be drafted freely. Sam or Margaux do the rest in `/admin/events`. The rule
sits where every change is written, so bulk edits and undo follow it too. Days are never shown to guests.

**Emailing guests:**

1. The AI drafts the message for one wedding and picks the guests. Test guests, and anyone without a
   current invitation to that wedding, are always left out, and each person is checked again just before sending.
2. The server sends a test of the exact email to Sam and Margaux.
3. The AI gives you a link showing the text and recipient count. **You approve it with your passkey**,
   and only then does it send. Changing one word means a new test. The database refuses edits to an
   approved email, and the sender works out the hash again from the exact text and recipients it is
   about to send, because the stored hash can be written by the AI's login.

The passkey step is deliberate. Guests write free text (messages, dietary notes) that the AI reads,
and someone could type instructions into it. The AI can complete a two-step call by itself, but it
cannot use your passkey. Email is the one action that cannot be undone.

Tools mark guest-written text as such, and leave out addresses and emails unless asked. What they
return goes to Anthropic or OpenAI.

**One code change to plan for.** Astro blocks form posts from other sites, and OAuth's token step is
exactly that. Replace the built-in check with our own in `middleware.ts`, with the same rules and an
exception for that single path, and test that every other endpoint still refuses.

## Rollback

**Yes, we can go back**, by paying for Notion again. It gets harder with time, because new data has to
be copied back.

The deliverable is **`docs/rollback-to-notion.md`**, written for an agent that has never seen this
project. It must be finished and rehearsed before cutover.

| It must contain | Detail |
|---|---|
| When to use it | Signs that call for rollback, and those better fixed in place. Who decides: Sam |
| The last Notion version | Version 2.2.12, commit `2b63a6d`, Netlify deploy `6b2c90abfedec23957c725fe`. Tag it `last-notion-release`. Rebuild from the tag if the deploy has expired |
| Everything it needs | Names and locations of every setting and secret, never the values. Which screens only Sam can use |
| Every step | The exact command, the expected result, and what to do if it differs |
| ID mapping | How rows created after the move get Notion pages, and what breaks: calendar links for those guests |
| Proof it worked | Login, RSVP, calendar and count checks, with commands |
| Going forward again | How to return to Postgres afterwards without losing anything |

**The steps it describes:**

1. Sam upgrades Notion to Plus. It takes effect immediately, about $26 a month.
2. Turn on a "closed for maintenance" notice for RSVPs, so nothing changes during the copy.
3. Take a Postgres backup.
4. Run `scripts/copy-back-to-notion.ts`. It shows its changes first, then writes guests, RSVPs and
   events changed since cutover, and creates pages for new ones.
5. Turn `global.postgresBackend` off and redeploy, or republish the old deploy.
6. Clear the guest cache, refresh calendars, run the checks, and reopen RSVPs.

**To keep this possible until after June 7, 2027:**

- Do not delete the Notion workspace, `notion.ts`, the Notion secrets or the flag.
- Update `copy-back-to-notion.ts` whenever the guest, RSVP or event tables change. A test fails if a
  column is neither copied nor listed as deliberately skipped.
- Rehearse with the 🤖 test guests only: once before cutover, once in March before the RSVP deadline.

Budget and planning pages are not copied back automatically. The runbook covers exporting them as CSV.

## Schedule

### How the work is split

The main session owns the plan, the shared pieces and every merge. Subagents do the building, each in
its own worktree and its own files, and a different agent reviews each piece.

| Track | Owns |
|---|---|
| A. Data | Schema, migrations, importer, copying files to iCloud Drive |
| B. Site | `src/lib/store/`, RSVP saving, guest actions |
| C. Access | Passkeys, sessions, OAuth |
| D. Admin screens | `src/pages/admin/` |
| E. Budget | Calculations and their proof |
| F. Safety | Rollback runbook, copy-back script, backups, CI |
| G. MCP | Tools and email approval |
| H. Review | Security, and comparing old with new. Writes no features |

**Rules for agents:**

- The schema and function signatures are agreed and merged first. After that, only track A changes the
  schema.
- **One browser test run at a time**, because the tests always use port 1213. Type checks and unit
  tests can run side by side. Each worktree gets its own local database.
- No real guest names in code, tests, commits or PRs.
- Agents never publish to production, email guests, or write to Notion beyond the 🤖 guests.

**Overnight limits.** Commits here are signed and need Sam's Touch ID, so agents cannot commit while
Sam sleeps. They leave finished, tested work in their worktrees with a summary, and Sam approves the
commits in the morning. Merging and going live also wait for Sam.

### Monday, December 28: foundations

- [x] Notion on monthly billing; integration connected; inventory done.
- [x] Sam: Neon account created.
- [x] Sam: two Neon projects (`sargaux.com` and `sargaux.com-test`), Postgres 18, AWS `us-east-2`.
- [x] Sam: in Netlify, `DATABASE_URL` with a value per deploy context: the live project for Production,
      the test project for previews and branch deploys. `DATABASE_URL_MCP` is a second login, made
      with `scripts/sql/mcp-role.sql`, for Production only. Also both direct strings in `.env.local`. GitHub needs only a
      read-only backup login, added with the backup job.
- [x] Sam: install Postgres 18 on this Mac with Homebrew. Same major version as Neon.
- [x] Agree the schema and function signatures: `src/db/schema.ts` and `src/lib/store/contract.ts`.
- [x] Download everything from Notion with `./scripts/export-notion.mjs`, including files and **every
      calculated budget value**: 628 pages, 17 tables, 68 files.
- [ ] Sam: copy that export somewhere safe outside the repo, and request Notion's own export too.
- [x] Copy the 27 missing files into Wedding Docs. All checksums match.
- [ ] *Overnight:* tracks A, B, C, E and F.

### Tuesday, December 29: data and site

- [ ] Sam: approve commits. Sign in to AWS to create the private backup bucket.
- [x] Import into a private database; Sam decides any RSVP disagreements.
- [x] The full test suite passes on Notion and on Postgres.
- [ ] *Overnight:* essential admin screens, guest actions, copy-back script.

### Wednesday, December 30: admin essentials

- [x] Guests, Households, RSVPs, Events, History, and a plain list-and-edit screen for the rest.
- [ ] Sam and Margaux each add two passkeys and do three real tasks.
- [x] First security review. Tests prove a guest session, gallery pass and test guest are refused.
- [ ] *Overnight:* full comparison, and first versions of the budget screens.

### Thursday, December 31: compare and rehearse

- [x] For **every guest**, compare old and new: login by full name, envelope line and alias; household;
      invitations; RSVP pre-fill; calendar file.
- [x] Every budget line, vendor and category matches to the cent. Counts match for every table. Every
      recorded file path exists in Wedding Docs.
- [x] Restore a backup.
- [x] Rehearse the rollback with the 🤖 guests. Passed December 29; see the log in the rollback guide.
- [x] Contact sync: turned off. Group emails go through the MCP server, see `2026-12-29-contact-sync.md`.

### Friday, January 1: cutover

> **Done three days early, December 29, 2026 at 17:45 UTC.** No guest replied during the switch, so step 4
> wasn't needed. The browser tests moved to Postgres the same day. Still open: step 6's lock, step 7, Margaux's passkey, and connecting Claude and ChatGPT.

1. **12:00 New York time, go/no-go.** Any failing check means no cutover. Waiting costs $26.13.
2. Fresh Notion copy and Neon backup, final import, final comparison.
3. Release 3.0.0 with `FEATURE_GLOBAL_POSTGRES_BACKEND` on **in Netlify's settings, for Builds and
   Functions**, never in `netlify.toml`. Then open an existing calendar link and check its events are
   still there: it proves Netlify tells our code that this is production.
4. Import again to catch RSVPs sent to the old version during the deploy, without overwriting newer
   answers.
5. Test login, RSVP, confirmation email and calendar as a 🤖 guest. Run `scripts/verify-rollout.mjs`
   and refresh calendars.
6. Lock the Notion databases. Watch until evening.
7. **Sam decides whether to cancel Notion Plus before January 2.**
8. *Overnight:* remaining admin screens and MCP tools.

### Saturday and Sunday, January 2–3: screens and MCP

- [ ] Saturday: budget, dashboard, gifts and thank-yous, planning pages, file entries.
- [ ] Saturday: MCP sign-in and read tools. **Connect ChatGPT first**, since it is the less certain one.
- [ ] Sunday: change tools, bulk edit, email approval. Second security review.
- [ ] Sunday: Sam and Margaux each complete a real task from their own app, and it shows in History
      under the right name.
- [x] Update `CLAUDE.md`, `docs/cancelling-an-event.md` and `docs/test-guests.md`.

If the weekend runs short, bulk edit and email wait. Nothing is lost, because every table already has a
basic screen.

### After the move

- [ ] By mid-February: the France call list, see [2026-12-29-france-call-list.md](2026-12-29-france-call-list.md).
      Until then the old script would read out-of-date Notion data, so don't run it.
- [ ] Delete used and expired `pending_changes` rows on a schedule, with the site's own login. The AI
      apps' login can't delete anything.

### After June 7, 2027

- [ ] Remove `notion.ts`, `@notionhq/client`, the flag, the secrets and the copy-back script.

**Known risk: keeping the database awake.** Someone who read the code could send a sign-in request every
few minutes and use up Neon's free hours in about 17 days, which would stop RSVPs. Rate limits can't
catch traffic that slow. Check the usage in Neon each week, and turn on paid usage if the hours climb.

**If the cutover slips,** the same steps apply later. France RSVPs close April 1 and around 90 guests
have not replied to anything, so if it has not happened by March 1, stay on Notion until after June 7.

## Main risks

| Risk | Protection |
|---|---|
| The deadline pushes us into a bad cutover | Fixed go/no-go; waiting costs $26.13 |
| A guest cannot log in | Matching code unchanged; every name and alias compared first |
| Calendar links break | IDs and signing secret unchanged; files compared |
| An RSVP is lost | Second import after deploy; every submission stored whole |
| Rollback fails when needed | Rehearsed before cutover and again in March |
| Parallel agents break each other's work | Separate files, schema agreed first, independent review |
| Previews touch real data | Separate database and separate Blobs store names |
| An AI makes a bad change | No delete permission, previews, undo, passkey for email |
| Both of you are locked out | Two passkeys each, plus the local script |
| Neon outage or limit | Cached guest list covers login and most pages; RSVP shows an error |

## Still open

These cannot be settled until something is built or an account exists:

- ChatGPT Go connecting to our server. OpenAI's help page lists only Business, Enterprise and Edu, so
  this is tested first on Saturday. `/admin` works on a phone either way.
- Whether a connected server also works in the ChatGPT phone app. Setup is web-only.
- Whether an iCloud link to one file inside the shared folder opens for both of you on every device.
  Try one contract from each phone. If not, the path still works.
- What Notion Free still allows here after Plus ends. The plan needs only that the pages stay
  readable, and we keep a full copy regardless.
- The daily sending limit on the Resend account, before the first large email.

## Sources

- AWS: [RDS price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-2/index.csv),
  [DSQL](https://aws.amazon.com/rds/aurora/dsql/pricing/),
  [DSQL data types](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-supported-data-types.html),
  [Aurora auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html),
  [Lightsail](https://aws.amazon.com/lightsail/pricing/), [public addresses](https://aws.amazon.com/vpc/pricing/)
- Neon: [pricing](https://neon.com/pricing), [plans](https://neon.com/docs/introduction/plans)
- Notion: [pricing](https://www.notion.com/pricing),
  [block limits](https://developers.notion.com/reference/workspace-block-limits)
- Passkeys: [SimpleWebAuthn](https://simplewebauthn.dev/docs/packages/server),
  [hostname rules](https://web.dev/articles/webauthn-rp-id)
- ChatGPT: [custom MCP servers](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt),
  [sign-in requirements](https://developers.openai.com/plugins/build/auth),
  [Business pricing](https://openai.com/business/chatgpt-pricing/), [Plus pricing](https://chatgpt.com/pricing)
- Claude: [connector sign-in](https://claude.com/docs/connectors/building/authentication),
  [plans](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- Verification: [changing Notion plans](https://www.notion.com/help/upgrade-or-downgrade-your-plan),
  [Netlify Blobs](https://docs.netlify.com/build/data-and-storage/netlify-blobs/),
  [Netlify function limits](https://docs.netlify.com/build/functions/configuration/)
- Craft: [pricing](https://www.craft.do/pricing), [API](https://support.craft.do/en/integrate/api)
- Neon: [Postgres versions](https://neon.com/docs/postgresql/postgres-version-support),
  [scale to zero](https://neon.com/docs/introduction/scale-to-zero)
- Notion: [exporting](https://www.notion.com/help/export-your-content)
