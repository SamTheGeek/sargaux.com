# Read-only MCP access for the parents

Planned and built December 29, 2026, as version 3.1.0. The steps under [Release](#release) are still to do.

The parents connect their own Claude or ChatGPT to `sargaux.com/mcp` and ask about guests and RSVPs.
They can't change any wedding data. The only money they see is what rooms in France cost and who has paid. The only admin page they can open is
Security, showing their own passkeys, devices and connected apps.

## What Sam decided

| Question | Answer |
| --- | --- |
| Which guests | Everyone, both families, both weddings |
| Emails and postal addresses | Yes, for at most 25 chosen people at a time |
| RSVP details | Events, France nights, and dietary needs |
| Messages guests left with their RSVP | No |
| Money | Only what rooms in France cost and who has paid. "Totals" means numbers of guests |
| Withdrawn invitations | Shown as "not invited" |
| Guest groups | Shown |
| Staff and 🤖 test guests | Never shown or counted |
| Emails to guests | Only admins write, see, test or send them. Parents get no test emails |
| Who a parent is | An admin picks their guest record when making the link |
| Security page | A parent can disconnect their own apps and manage their own passkeys |
| Apps | Claude and ChatGPT |
| Trial | The first parent helps with it |

## What they see

| They see | They never see |
| --- | --- |
| Names, groups, households, child, baby or plus-one | The budget, vendors, expenses, and payments to vendors |
| Attending, declined, awaiting reply or not invited, for each wedding | Gifts and thank-yous |
| Events each guest is coming to; Friday and Saturday nights in France | Our notes, on anything, and household labels |
| Dietary needs, marked as written by guests | Guests' messages, and replies as originally sent |
| What a night costs in France, what each person owes and has paid, and when | Room income in the budget, or any estimate |
| Email address, postal address and country, when asked for | Emails to guests: drafts, tests or what was sent |
| How many guests are invited, attending, declined and awaiting, for each wedding and event | Estimated headcounts, which come from the budget |
| | Staff, 🤖 test guests, history, planning pages and files |

- **A withdrawn invitation leaves no trace.** Any earlier answer, events, nights and counts for that
  wedding are left out too. Otherwise "not invited, but attending" would give it away.
- **Staff and test guests don't exist here.** Searching their name or opening their ID says there is
  no such person, and a household shows only its other members.
- **"No emails" is read as messages, not addresses.** Parents can still look up a guest's address, as
  decided above.

## Why it can't be a small switch

Three things in the current code would give a parent too much:

1. **Everyone in the `admins` table is a full admin.** A passkey is all `/admin` checks, and parents
   need a passkey to approve the connection.
2. **The `wedding:read` permission covers everything**, including the budget, gifts, notes and history.
   Even `get_household` returns room payments, gifts, notes and guests' messages.
3. **The MCP database login can read and change every planning table.** Hiding tools would leave that
   login behind them.

So the limit is enforced three times, separately: who the person is, which tools exist for them, and
what their database login can read.

## Design

### 1. People have a role

Add `role` to `admins`: `owner` (Sam and Margaux) or `viewer`. The column defaults to `viewer`, so a
row added carelessly gets the least. The same migration sets the existing rows to `owner`.

- `getAdminSession()` returns owners only. Every admin page and endpoint already goes through it, so a
  new one is safe by default.
- A new `getSignedInPerson()` returns either role. Only these use it: the approval page and its
  endpoint, the Security page, and the passkey endpoints behind it.
- A viewer who signs in at `/admin` goes to `/admin/security`. Any other admin page does the same.

**Every viewer is linked to their guest record** through `admins.guest_id`, which already exists. The
database requires it for viewers, and allows one person per guest. Because of the link, signing in here
also signs them in to the guest site as themselves, as it does for us.

Other code that treats every `admins` row as Sam or Margaux, and must ask for owners:

- The test send in `src/lib/guest-email.ts`, which goes to everyone in `admins`. **Now that viewers have
  a guest record, and so an email address, they would receive every test without this.**
- `requireOpenEmail` in `src/lib/store/changes.ts`, which stops Claude and ChatGPT changing Sam's and
  Margaux's addresses because tests go there. Parents get no tests, so theirs stay ordinary.
- `ensureAdmins` in `src/lib/admin/enrollment.ts`, which should set `owner` itself.

### 2. A separate permission and a separate list of tools

Add the OAuth scope `guests:read`: guests, their contact details and RSVPs, and what rooms cost and who has paid.

- Whatever the app asks for, approving as a viewer grants only `guests:read`, and the approval page
  says so. The token answer already states what was granted.
- The role is read from the database on every call, along with the scope. An old token can't outlive a
  change of role.
- `src/lib/mcp/server.ts` picks the tools, instructions and database login by role. The cached tool list
  (`described`) must become one per role.
- To a viewer, a tool like `get_budget` doesn't exist: "There is no tool with that name". It must not
  answer "reconnect and allow more", which would send them around the approval page forever.

Six tools, in a new `src/lib/mcp/viewer-tools.ts`, named like ours:

| Tool | Answers |
| --- | --- |
| `find_guests` | People by name, group, wedding or status. `includeContact` for up to 25 |
| `get_household` | One household: each person's answers, events, nights, room payment and dietary needs |
| `rsvp_summary` | How many guests are invited, attending, declined and awaiting, for one wedding, and staying each France night |
| `list_awaiting_reply` | Who hasn't answered, by household |
| `event_headcount` | People coming to each event |
| `room_payments` | The price of each night, who has paid, and who still has to |

These build each answer from a list of allowed fields. They don't reuse `detail()` or `loadPeople()`
and remove things: `loadPeople()` loads the budget as well, and a field added later would leak. The
rule for attending, declined or awaiting is moved out of `people.ts` and shared, so both sides always
give the same guest totals. The instructions sent to the app describe guests and RSVPs only, and don't
mention that a budget exists. Room sums use the budget's own code (`src/lib/budget/rooms.ts`), so they
match `/admin/housing`.

### 3. A database login that can't read the rest

A new login, `sargaux_viewer`, made by `scripts/sql/viewer-role.sql`. It can read five database views
and nothing else: no tables, and no writing.

| View | Holds |
| --- | --- |
| `viewer_guests` | Name, aliases (for search), household ID, kind, groups, invitations still standing, dietary, contact details, room payment, and the imported status that marks a "no" by phone. No removed, staff or test guests |
| `viewer_answers` | Guest, wedding, attending, the two nights, and whether the nights are known. Nothing for a withdrawn invitation |
| `viewer_event_choices` | Who is coming to each event, with the same people left out |
| `viewer_events` | Events shown on the site |
| `viewer_nights` | Nights with beds, and what each costs. The one price, never the expense it comes from |

Views rather than column permissions, because "hasn't said which nights" is worked out from the stored
reply, which also holds the guest's message. The view gives the result without opening the reply.

Test guests are also recognized by name in code (`isTestGuest`), so the viewer tools check that too.

`withMcpDb` in `src/lib/mcp/db.ts` takes the role, keeps one connection pool for each, and refuses a
viewer login that can read `guests` or `expenses` or write anything. The address is
`DATABASE_URL_VIEWER`. **If it is missing, viewers get an error and never fall back to our login.**
That is also the off switch.

### 4. The Security page

**For Sam and Margaux**, a new "Can look, not change" section. Changes need a recent passkey.

- **Add**: search for a guest, choose them, and get a one-time link. The person's name comes from the
  guest record. Staff, test guests, removed guests and anyone already linked can't be chosen, and the
  server checks this again.
- **New link**: for someone who has lost their passkey.
- **Remove**: disables the person and ends their passkeys, sessions, unused links and connected apps
  together. Nothing on the site does this today; `disabled_at` is only ever read. Adding the same guest
  later turns the same row back on, with a new passkey.

**For a parent**, the same page shows only what is theirs, without the admin menu:

- **Connected apps**: disconnect one.
- **Passkeys**: add one, or remove one. Removing one also disconnects their apps, as it does for us, and
  removing the last warns that they'll need a new link from Sam or Margaux.
- **Signed-in devices**: sign one out.

The page hides other people's items, but the server is what enforces it. `listAccess`, `revokePasskey`,
`revokeSession` and `revokeApp` currently cover everyone, so they take the person asking: owners can act
on anyone, viewers only on themselves. Someone else's item answers "not found", the same as one that
doesn't exist. The link endpoint lets a viewer make a link only for themselves, never for a new person.

A link an admin makes for a parent lasts **24 hours**, because 15 minutes is tight for opening a message
later. Links people make for themselves keep 15 minutes. Either works once.

Adding, removing and self-service changes are all recorded in the access history.

A parent's page also shows the address to connect an app to.

## Build order

1. **Roles.** Migration, `getSignedInPerson()`, the three owner-only fixes, tests. Nothing visible.
2. **Database.** Views, `viewer-role.sql`, the login check, tests.
3. **Tools and permission.** `guests:read`, viewer tools, tool list by role, approval page text.
4. **Screens.** Both versions of the Security page, with its guest search, and a one-page
   [guide for the parents](../parents-guide.md). Sam or Margaux writes or approves the French.
5. **Release**, below.

One PR is reasonable. If split, 1 goes first, and no viewer is added until all of it is live.

## Tests

In `viewers-db`, with the login's limits in `db-roles-db`, the pages in `admin-screens-db` and test
emails in `guest-email-db`.

- A viewer's session opens no admin page or endpoint except Security and its passkey endpoints. Loop
  over the files in `src/pages/admin` and `src/pages/api/admin`, so a new one is covered without anyone
  remembering.
- On Security, a viewer sees only their own items, and can't end anyone else's or make a link for
  anyone else, even with a real ID.
- A viewer must have a guest, who can't be staff, a test guest, or already linked.
- A viewer who asks for `wedding:write` is granted `guests:read` only.
- A viewer sees exactly the six tools, and every owner tool is unknown to them.
- Fill every private field with a marker word, call every viewer tool, and find the marker nowhere.
- `sargaux_viewer` can read the five views, no table, and write nothing.
- No answer contains money other than room prices and payments, a staff member or a test guest, by search, ID, household or count.
- A withdrawn invitation, with an old "yes" on record, reads the same as never having been invited.
- Guest totals match the owner tools on the same data.
- With viewers who have email addresses, a test email still goes to Sam and Margaux only.
- Removing a parent stops their token on the next call.
- Changing someone's role changes what an existing token can do.

## Release

1. Apply the migration to test, then live, before merging. The 3.0.4 site and apps work unchanged on the
   migrated database. The exception is `scripts/admin-enroll.ts` from an older checkout: it can't add a
   **new** admin. New links for existing ones still work.
2. Run `mcp-role.sql` on live again, **before merging**. The new code reads `role` through our own apps'
   login, and without it test emails and changing a guest's email address fail there.
   Then run `viewer-role.sql` on live. Save `DATABASE_URL_VIEWER` in Netlify: Production, Functions, secret.
3. Merge and deploy. Check `/admin` and our own connected apps still work.
4. The first parent helps with the trial: add them, connect **both** apps if they have both, and leave
   them connected for an hour. Test guests can't be chosen, so this can't be tried on one.
5. Add the others one at a time, ideally in person or on a call.

**Going back to an older version makes every viewer a full admin**, because older code doesn't know
about roles. Before any rollback past this release, remove or disable all viewers. Add this to
`docs/rollback-to-notion.md` as well.

## To check early

- **Narrower permission than asked.** The apps are told about `wedding:read` and `wedding:write`, and a
  viewer is given something else. The standard allows it, but if either app asks for its original list
  again when renewing, a strict answer would drop the connection after 30 minutes. So a viewer's app
  gets what was granted instead of an error. The hour in the trial shows whether both apps accept it.
- **Which plans allow it.** Claude's help page says custom connectors work on every plan, with one
  connector on Free, but its FAQ says Free has none. The connector is added on the web or desktop, then
  works on the phone. For ChatGPT, sources disagree on Plus and Pro and say nothing on Free. Ask each
  parent which plan they have, and test on that plan.
- **Privacy.** What a parent looks up goes to Anthropic or OpenAI, including guests' addresses and
  diets. The guide should ask them to turn off training on their chats first.

## Not included

Limits by side or by wedding, any changes by parents, a read-only web page, and showing who looked up
what. The role column leaves room for each.
