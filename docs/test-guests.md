# Synthetic test guests

Playwright, CI, and local authenticated testing use **dedicated synthetic guests** in the real guest list — never the couple's records or any real guest.

## Records

| Full Name   | Role              | Party        | Invitations   | Country |
|-------------|-------------------|--------------|---------------|---------|
| Alex Rivera | Primary test login (`TEST_GUEST_NAME`, `LOCAL_TESTING_USERNAME`) | With Jordan Chen | NYC + France | USA |
| Jordan Chen | Party member      | With Alex Rivera | NYC + France | USA |
| Riley Dubois | French-language login (`TEST_GUEST_FRANCE_NAME`) | Alone | NYC + France | FRANCE |

What marks them as test guests:

- **By name, on both backends**: `isTestGuest()` in `src/lib/test-guests.ts`. In Notion this is the only marker. Their pages have a robot icon (🤖), but there is no **Test Guest** checkbox, and the code that looks for one finds nothing.
- **In Postgres, also by `guests.is_test`**. The import sets it from the names. `/admin` shows it but can't change it.

The import brings them into Postgres too. CI uses the Notion ones, because the Playwright build runs on Notion. The `*-db.spec.ts` tests don't use them: they invent their own guests in a throwaway database.

The same names exist in the hardcoded dev fallback list (`src/lib/auth.ts`) so login works when `FEATURE_GLOBAL_NOTION_BACKEND` is off.

## Where the bots can log in

Their names are public (this repo), so the login refuses them except where a stranger can't use them. The decision is `testGuestsAllowed()` in `src/lib/test-guest-login.ts`:

- **`npm run dev` and the Playwright server** — `global.testGuestLogin` (never set in `netlify.toml`).
- **Deploy previews, only with the secret header** — builds there have `global.previewTestGuestLogin`, and a request must carry `X-Test-Guest-Login` equal to the `TEST_GUEST_LOGIN_SECRET` runtime secret (Netlify, Deploy Previews context only). This is how `.github/workflows/lighthouse-preview.yml` signs in to audit every page. Without the header, a bot name gets the same 401 as an unknown name.
- **Production** — never. It doesn't build with either flag.

## What tests do

- **RSVP API / security suites** log in as Alex Rivera, submit RSVPs, and **delete** that party's RSVP Responses rows on every run. Guest List `RSVP` status for the party is rewritten — that churn is expected and isolated.
- **Never** point tests at Samuel Gross, Margaux Ancel, or any real guest. A prior regression wiped the couple's real RSVP when tests used Sam's record.

## Exclusion from production operations

Synthetic guests must **never** be counted or emailed. `isTestGuest()` / `excludeTestGuests()` are applied in:

- `POST /api/admin/send-stds` and `POST /api/admin/send-email`
- Emails drafted through the MCP server, and its lists and counts
- Counts in `/admin` and the budget's headcounts
- `refreshAllICS()` reporting totals (calendars still refresh for test tokens)
- Invitation/reporting scripts: `count-*-invitations.mjs`, `generate-invitation-csv.mjs`, `generate-rsvp-followup-*.mjs`, `find-missing-addresses.mjs`, `check-usps-imb-status.mjs`

## Rules

1. **Never delete** the synthetic guests, in Notion or Postgres — their IDs are baked into calendar subscription tokens; deletion invalidates URLs permanently.
2. **Never** add real guest PII to the repo; extend the synthetic party or add new synthetic records.
3. When adding a new synthetic guest, update `TEST_GUEST_DISPLAY_NAMES` in `src/lib/test-guests.ts` and `TEST_GUEST_NORMALIZED_NAMES` in `scripts/lib/test-guests.mjs`, or they are counted and emailed as real. In Postgres, also run `update guests set is_test = true where id = '<their id>'`.
