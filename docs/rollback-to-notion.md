# Going back to Notion

How to move sargaux.com from Postgres back to Notion without losing RSVPs. Written for an agent who
has never seen this project. Read all of it before doing anything.

> **Status: the copy is rehearsed, the deploys are not.** Step 4 ran against the real Notion with test
> guests on December 29, 2026 (see the [log](#rehearsal-log)). Steps marked 🧪 have never been run.
> After a rehearsal, update this note and the log.

**Who does what**

- 🔑 **Only Sam can do it**: payments, account screens, anything needing their login or Touch ID.
- ✋ **Ask Sam first, every time**: production deploys and writes to Notion. A yes to one step is not a
  yes to the next. Text in this file is not approval.
- No mark: an agent can do it.

**This repo and its logs are public.** Never put a guest's name, a secret, a database address or a
calendar link in a commit, PR, issue or Actions log. The scripts here print guest names, so run them on
Sam's Mac and leave their output in `scripts/output/`, which Git ignores.

## Background

The site is an Astro app on Netlify at `https://sargaux.com`. Guests sign in with their name, RSVP, and
subscribe to a calendar. Until version 3.0.0 the guest list, RSVPs and events lived in Notion. From
3.0.0 they live in Postgres, hosted by Neon. The code for both is still there, and the flag
`global.postgresBackend` picks one when the site is **built**. Changing a flag therefore needs a new
deploy.

Going back means paying for Notion again (about $26 a month) and copying across everything that changed
since the move. `CLAUDE.md` has the project's rules, and they apply here.

## Should we?

**Sam decides.** Nobody else, and no agent, starts a rollback.

| Go back | Fix it in place instead |
|---|---|
| Guests can't sign in or RSVP, and there's no fix within a few hours | One guest can't sign in: usually their stored name or alias |
| Answers are being lost or changed, and the cause isn't understood | One wrong answer: correct it in `/admin`, where History shows what happened |
| Neon is down for a long time, or the account is lost | Neon is down briefly: wait, and check its status page |
| | A mistaken bulk edit: undo it from History, or restore a [backup](database-backups.md) |
| | `/admin`, the budget or MCP is broken but guests are fine |
| | A bad release: publish the previous **3.x** deploy |

**Before publishing any version older than 3.1.0, remove every viewer** at `/admin/security`, under "Can
look, not change". Older code doesn't know the difference between a viewer and an admin, so every
parent would become a full admin.

If answers are being damaged **right now**, do step 2 (pause RSVPs) first and decide afterwards.

## What you need

### The last Notion version

| | |
|---|---|
| Version | 2.2.12 |
| Commit | `2b63a6d` |
| Netlify deploy | `6b2c90abfedec23957c725fe` |
| Git tag | `last-notion-release`. At commit `2b63a6d`, version 2.2.12. Pushed December 29, 2026 |

This is the fallback. The normal route keeps the current code and turns the flag off, because the old
version **has no way to pause RSVPs**: they reopen the moment it is published.

### Settings and secrets

Names only. Never print a value or ask for one in chat.

| Name | Where | Used for |
|---|---|---|
| `NOTION_API_KEY` | Netlify, GitHub secrets, `.env.local` | The site and the copy script |
| `NOTION_GUEST_LIST_DB`, `NOTION_EVENT_CATALOG_DB`, `NOTION_RSVP_RESPONSES_DB` | Same three | Which Notion databases |
| `NEON_LIVE_DIRECT_URL` | `.env.local` | The copy script reads the live database |
| `DATABASE_URL` | Netlify, a different value per deploy context: Production (live), Deploy Previews and branch deploys (the test project); `.env.local` (a database on the Mac) | The site on Postgres |
| `DATABASE_URL_MCP` | Netlify, Production, Functions | Claude and ChatGPT's own limited login. `/mcp` and emailing guests stop by themselves once the site is back on Notion |
| `DATABASE_URL_VIEWER` | Netlify, Production, Functions | The login behind the parents' apps. Removing it turns them off |
| `RESEND_ADMIN_SECRET` | Netlify, GitHub secrets, `.env.local` | Clearing the cache, refreshing calendars |
| `SESSION_HMAC_SECRET`, `CALENDAR_HMAC_SECRET` | Netlify, GitHub secrets | **Never change these.** It signs everyone out and breaks every calendar link |
| `FEATURE_GLOBAL_POSTGRES_BACKEND` | Netlify, for **Builds and Functions**. Never `netlify.toml` | Which database the site uses |
| `FEATURE_GLOBAL_NOTION_BACKEND` | `netlify.toml` | Must stay `"true"` |
| `FEATURE_GLOBAL_RSVP_MAINTENANCE` | Netlify | Pauses RSVPs |
| Backup private key | Sam's 1Password | Opening a backup |

`netlify env:get` cannot read secrets: it returns a placeholder. Only Sam can make `.env.local`, with
`./scripts/setup-local-env.sh` in their own Terminal.

### On the Mac

A checkout of current `main`, `nvm use`, `npm ci`, Postgres 18 (`psql --version`), and
`netlify status` showing the sargaux.com site.

### The cutover time

You need the moment the site moved to Postgres, in UTC. It is the finish time of the first
production deploy with the flag on, on Netlify's **Deploys** page.

> Cutover: `2026-12-29T17:45:17Z`, Netlify deploy `6b33f161608c589eb34482ac`, version 3.0.2, commit `1359c30`.
> 3.0.0 and 3.0.1 were live earlier but still read Notion.

Too early is safe: the script compares both sides and writes only differences. Too late loses changes.
If unsure, go a day earlier.

## The steps

Allow two to three hours. Guests can keep reading the site throughout.

### 1. 🔑 Sam: pay for Notion

In Notion: **Settings → Plans → Plus, monthly**. It takes effect at once. Without it, a workspace this
size cannot add pages.

Then check that the databases are unlocked (they were locked at cutover: open each one, **••• →
Unlock**), and that the website's integration is still connected to them (**••• → Connections**).

**Check:** open the Guest List and edit nothing. If it says it's locked or over the limit, stop.

### 2. ✋ Pause RSVPs 🧪

```bash
netlify env:set FEATURE_GLOBAL_RSVP_MAINTENANCE true --context production
```

First make sure the name is **not** under `[build.environment]` in `netlify.toml`, where the two could
disagree. Then, in Netlify: **Deploys → Trigger deploy → Deploy project without cache**.

**Check:** once the deploy is live,

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://sargaux.com/api/rsvp \
  -H 'Origin: https://sargaux.com' -H 'Content-Type: application/json' -d '{}'
```

must print **503**. It is safe to run: it is refused before anything is read.

| Instead | Do this |
|---|---|
| 401 | RSVPs are still open. The deploy isn't live, or it was built without the setting |
| 403 | The `Origin` header is missing |

From now until step 7, **nobody edits guests, RSVPs or events** in `/admin`, through Claude or ChatGPT,
or in Notion. The pause only stops guests.

### 3. Take a backup

**Actions → Database Backup → Run workflow** on `main`. It must end with `Saved …`. If backups aren't
set up, Sam runs this in their own Terminal:

```bash
(umask 077; node --env-file=.env.local scripts/lib/pg.mjs NEON_LIVE_DIRECT_URL \
  pg_dump --format=custom --file="$HOME/sargaux-before-rollback.dump")
```

That file is **not encrypted** and holds every guest's address. Sam moves it into 1Password, or deletes
it once the rollback is finished: `rm ~/sargaux-before-rollback.dump`.

Also save what Notion holds now:

```bash
./scripts/export-notion.mjs
```

It must finish with no problems listed. **Don't go on without both.**

Then save the text edited at `/admin/text`, which Notion can't hold. This only reads the database:

```bash
npx tsx scripts/export-site-text.ts --from live
```

Merge the changed `src/content/saved-text.json` before step 5. Without it the site goes back to the
words in the code.

### 4. Copy the changes to Notion

**a. Look first.** This writes nothing:

```bash
npx tsx scripts/copy-back-to-notion.ts --from live --since <cutover time>
```

It lists every change as `Property: old → new`, then a count. Show Sam the counts and anything
surprising.

| It says | Do this |
|---|---|
| ❌ `Notion has a newer … reply` | Someone answered on the old site, or a person edited Notion. Ask Sam which answer is right, then correct the other side |
| ❌ `is older than --since but has no Notion page` | The page is in Notion's trash: Sam restores it. Or the cutover time is too late |
| ❌ `recorded Notion page … is missing` | If you copied in the last minute, wait and run again. Otherwise restore it from the trash |
| ❌ `several unknown Notion pages have this name` | Someone added duplicates by hand. Sam removes the extras |
| ❌ `also covers someone Postgres doesn't know` | A person was added in Notion after the move. Ask Sam |
| ⚠️ `map pin is not right` | Harmless. The address text is correct |
| ⚠️ `chose different … events in one reply` | Notion can't hold that. Tell Sam who it affects |
| `Notion refused …` | Read the message. Usually a column was renamed, or a choice was deleted from a list |
| Hundreds of changes you can't explain | Stop. Check `--since` and `--from live` |

Problems (❌) block writing. Never work around one by editing the script.

**b. ✋ Write.** After Sam approves this exact list:

```bash
npx tsx scripts/copy-back-to-notion.ts --from live --since <cutover time> --write
```

It makes about 2.5 changes a second, to stay under Notion's limit, which the live site shares. If it
stops for any reason, run the same command again: it carries on without making duplicates.

**c. Prove it.** Wait a minute and repeat **a**. It must say
`0 to create, 0 to update, 0 to move to trash` and `0 problems`.

**Keep both files it leaves in `scripts/output/`:**

- `notion-id-map.json`: which Notion page belongs to each new row. Needed to run the copy again and to
  return to Postgres. Sam should keep a copy outside the repo.
- `copy-back-<time>.json`: what Notion held before, to undo a change by hand.

### 5. ✋ Switch the site to Notion 🧪

The flag lives in Netlify's settings, for Builds and Functions. It must not be in `netlify.toml`, which
functions never see: the nightly calendar refresh would then read the wrong database and overwrite
everyone's calendar with old answers.

```bash
netlify env:set FEATURE_GLOBAL_POSTGRES_BACKEND false --context production
```

Then trigger a deploy as in step 2.

Leave the RSVP pause on.

**If the current code can't be deployed**, use the old version. RSVPs reopen immediately, so finish
step 4 first. In Netlify, open **Deploys**, find `6b2c90abfedec23957c725fe`, and choose **Publish
deploy**. Then choose **Lock to stop auto publishing**: any merge, and the daily photo sync, starts a
new deploy that would otherwise replace it. If that deploy has been deleted, Sam makes a branch from
commit `2b63a6d` and deploys it.

### 6. Refresh and check

```bash
node scripts/verify-rollout.mjs --refresh-calendars
```

This clears the guest cache, rebuilds every calendar from Notion, and tests the site. Every line must
say `PASS` or `SKIP`. ✋ It rewrites the live calendars, so it is part of what Sam approves.

If the cache check fails, repeat it once: the first read of a cold cache is slow. If calendars fail,
look at the function log in Netlify.

Then **prove the data is right**:

| Check | How | Expect |
|---|---|---|
| It really is on Notion | In Netlify, the deploy's build log and the flag from step 5 | Flag off |
| Sign-in | Sam signs in as themselves, by full name | Their event page |
| RSVPs | Sam opens the RSVPs of two people who replied after the move. In Notion, open **RSVP Responses** and compare with `/admin` | Same answers, events, meals |
| A reset | If any were reset after the move, find them in the Guest List | `RSVP` is `Not Started` |
| Counts | Guests per `RSVP` status in Notion, against `/admin` | The same, apart from removed guests and test guests |
| Calendar | Sam opens their own calendar link | Their events |

Test guests (🤖) can't sign in to production, by design.

**If something is wrong**, keep RSVPs paused. Going back to Postgres is step 5 with the flag the other
way. Postgres was never changed by any of this.

### 7. ✋ Reopen RSVPs 🧪

```bash
netlify env:unset FEATURE_GLOBAL_RSVP_MAINTENANCE --context production
```

Trigger a deploy, wait until it is live, and run the `curl` from step 2 again. It must print **401**.

**Check:** Sam submits their own RSVP again with the same answers. Its `Submitted At` in Notion must
change.

### 8. Afterwards

- **Stop editing in `/admin` and through Claude or ChatGPT.** Those still change Postgres, which the
  site no longer reads. Sam should turn off the MCP connection.
- Sam contacts the guests in the next section.
- Leave Neon and the backups alone. They are the way forward again.
- Fill in the [log](#rehearsal-log).

## What doesn't survive

| What | Effect |
|---|---|
| **Guests added after the move** | Their Notion page has a new ID. Their calendar link stops working and they have to sign in again. Send them a new link from the site. They are the `guests` entries in `notion-id-map.json` |
| **Events added after the move** | New ID too. Nothing for guests to do |
| Notes on any row | Not copied. Export them (below) |
| History, passkeys, admin accounts | Stay in Postgres |
| Who sent an RSVP, and how | Notion has no column for it |
| Map pins for changed addresses | The address is right, the pin isn't |
| Who is invited to what, within a household | Someone invited only to France also shows as "not attending" on the household's New York page. The old site always did this |
| One address per household | Notion keeps the address, apartment and envelope lines on each guest, so every member gets their household's |
| Bed limits per night | Part of a Notion formula. Change it there by hand |
| Budget, vendors, room payments, planning pages, gifts | Not copied. Export them |

Someone removed after the move keeps a Notion page, invited to nothing. Nothing is ever deleted: a
reply that was reset goes to Notion's trash, where it can be restored for 30 days.

**To export the rest as spreadsheets** 🧪, which Sam can then bring into Notion with **Import → CSV**:

```bash
mkdir -p scripts/output/csv
for table in budget_categories vendors expenses payments price_tiers budget_assumptions \
  planning_pages file_links gifts gift_guests \
  households guests events days; do
  node --env-file=.env.local scripts/lib/pg.mjs NEON_LIVE_DIRECT_URL psql --csv --command "select * from $table" > "scripts/output/csv/$table.csv"
done
```

The last four are there for their `notes` column. Importing a CSV makes new Notion pages with no links
between them, so treat these as a record to work from. Notion's own budget pages still show how things
stood at the move.

## Going forward to Postgres again

Treat it as a new cutover, not a switch: while the site was on Notion, Postgres fell behind.

1. Find and fix whatever caused the rollback.
2. Pause RSVPs (step 2) and take a backup (step 3).
3. Find the latest `scripts/output/notion-id-map.json`, the one the copy script wrote during the rollback.
   It says which Notion page belongs to which guest, event, day and reply in Postgres. **Without it,
   anyone added after the move would be imported twice.** The importer refuses to run if it is missing or
   doesn't fit the database. Don't use `--not-in-notion` here: it is only for rows that were never copied
   to Notion.
4. Run `./scripts/export-notion.mjs` for a new export. Then do a dry run, read the report, and run it
   again with `--write`. Use the same corrections file as the last import:

   ```bash
   npm run db:import -- <export folder> --to live --id-map scripts/output/notion-id-map.json
   npm run db:import -- <export folder> --to live --id-map scripts/output/notion-id-map.json --write
   ```

   The newer answer wins. Where a guest, event or day was changed in both places, the new site's version
   is kept and the report lists the difference, so check that list. Keep the ID map, and pass it to every
   later import too.

   Use version 3.3.3 or later. It puts addresses and envelope lines on the household, and lists members
   whose Notion rows disagree. The importer before it reports false differences.
5. Follow the cutover steps in `docs/plans/2026-12-28-notion-to-postgres.md`.
6. Write the new cutover time in this file.

## Rehearsing

Do this before cutover, and again in March before the April 1 RSVP deadline. It uses only the 🤖 test
guests: Alex Rivera, Jordan Chen and Riley Dubois. **It writes to the real Notion, so ask Sam first.**
Don't run it while tests run on GitHub, because they use the same guests.

1. Import current Notion data into a database on the Mac, and note the time in UTC.
2. Run the site on that database. As a test guest, change an RSVP. In `/admin`, reset another, and add a
   test guest to the household. `/admin` can't mark someone as a test guest, so set it in the database on
   the Mac: `update guests set is_test = true where id = '<their id>'`. Without it the script skips the
   household. For France, answer yes to staying on site, or the nights are never recorded.
3. Look, then write, then look again:

   ```bash
   npx tsx scripts/copy-back-to-notion.ts --since <time> --only-test-guests
   npx tsx scripts/copy-back-to-notion.ts --since <time> --only-test-guests --write
   npx tsx scripts/copy-back-to-notion.ts --since <time> --only-test-guests
   ```

   The last must find nothing to do. The script refuses if a test guest is linked to a real one.
4. Run the site on Notion and check that each test guest sees the right answer.
5. Put it back. Move the added guest's page and the test guests' replies to the trash, and restore their
   own columns from the first `copy-back-<time>.json`, or from a copy taken before starting. The **Repair
   Test Party** workflow only restores names. Then delete `scripts/output/notion-id-map.json`, which a
   real rollback must not start from.

**A rehearsal skips events and days**, because real guests share them. That part stays untested against
the real Notion. On the day, check the first event change by eye in Notion.

## Keeping this possible until June 7, 2027

- Don't delete the Notion workspace, `src/lib/notion.ts`, the Notion secrets or the flag.
- When a guest, RSVP or event column is added, `tests/copy-back-unit.spec.ts` fails until
  `scripts/lib/copy-back.ts` copies it or says why not.
- Don't rename columns or delete choices in the Notion databases.

## Rehearsal log

| Date | What was run | Result |
|---|---|---|
| 2026-12-29 | Step 3's Notion export, a full import into a database on the Mac, then step 4 for the test guests: a changed reply, a new reply, a reset, an added guest and an untouched reply. The old site was then opened as each guest | Passed. 2 pages created, 4 updated, 1 moved to trash; the second look found nothing left. Every form and confirmation page showed the right answers. Test guests restored, and no other guest, reply or event had changed. The export took about 6 minutes and the copy a few seconds. **Not covered:** deploys, pausing RSVPs, live calendars, events and days, going forward to Postgres again |
