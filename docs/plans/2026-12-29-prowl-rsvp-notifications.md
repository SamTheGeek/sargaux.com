# Prowl notifications for RSVPs

**Date written:** 2026-12-29
**Status:** Built. Sam still has to make the key and check a real push (steps 1, 6 and 7).

## Goal

Sam's phone gets a push notification through [Prowl](https://www.prowl.app/api) each time a guest sends
an RSVP on the site, whether it is their first reply or a change to one.

New York RSVPs are closed, so in practice this is for France, which closes on April 1, 2027. The code
handles both weddings.

## What Sam sees

> **France RSVP: 2 of 3 coming**
> Coming: Alex Rivera, Jordan Chen
> Not coming: Riley Dubois
> Staying Friday and Saturday
> Left a message

- The title starts "France RSVP" for a first reply and "France RSVP changed" for a later one. If nobody
  is coming, it ends "not coming".
- Tapping it opens `/admin/guests/{id}` for the guest who replied, behind the usual passkey.
- Names come from the form as submitted, so a newly named plus-one shows their real name.
- **Dietary needs and messages are mentioned but not quoted.** Notifications pass through Prowl and Apple
  and show on the lock screen. Names and attendance are the least that makes the push useful.

## When a guest changes their reply

Sam would like the new push to replace the old one. **Prowl can't do that.** Its
[API](https://www.prowl.app/2/openapi.yaml) can add a notification, but has no way to replace, update or
delete one. The only calls are `add`, `verify` and two for getting keys.

Reusing the `idempotency-key` wouldn't do it either. Prowl describes that key as a way to prevent
duplicates on a retry, so a changed reply sent with the first one's key would probably be dropped,
leaving Sam with the old answer.

So a change sends a second push that stands on its own. It gives the whole current answer and what it
was before, and the first push can be ignored:

> **France RSVP changed: 1 of 3 coming**
> Coming: Alex Rivera
> Not coming: Jordan Chen, Riley Dubois
> Before: Alex Rivera, Jordan Chen

Real replacement would need a different push service that supports it.

## When it sends

| What happens | Push? |
| --- | --- |
| Guest sends or changes an RSVP on the site | Yes |
| RSVP is refused (validation, closed, household changed) | No |
| Sam or Margaux records one in `/admin`, or through Claude or ChatGPT | No, they already know |
| `scripts/record-manual-rsvp.ts` | No |
| Nights changed at `/admin/housing`, or an RSVP reset | No |

So the call goes in `POST /api/rsvp`, not in `submitRSVP()`, which the script also uses. It works on
either backend.

## How it works

**New file `src/lib/prowl.ts`**, with two functions:

- `rsvpNotification(...)` builds the title, text and link. It has no side effects.
- `sendProwl(...)` posts JSON to `https://api.prowl.app/2/add` with `fetch`. No new dependency. It never
  throws, and does nothing if `PROWL_API_KEY` is unset.

**In `src/pages/api/rsvp.ts`:**

1. Before saving, call `getLatestRSVPForParty()` to learn whether this household has already replied, and
   who was coming. If that lookup fails, carry on and use the "France RSVP" title with no "Before" line.
2. Start the push as soon as `submitRSVP()` succeeds, alongside the calendar and email work.
3. Await it before returning. Netlify can freeze the function once it responds, which would lose a push
   still in flight.

**A Prowl problem must never affect the guest.** Each try stops after 2.5 seconds. A network error,
timeout, 5xx or `server_error` gets one retry, so the worst case is about 5 seconds, partly hidden by the email sending.
After that it is logged and dropped. The RSVP is already saved and shows in `/admin/rsvps`.

Three details that are easy to get wrong:

- **Prowl answers 200 even when the key is bad.** Success means `notifications[0].status` is `"sent"`.
- **Prowl's answer contains the API key**, so never log the response body. Log only the HTTP status and
  the error code, and no guest names.
- **Make a new random `idempotency-key` for every submission, and reuse it only for that submission's
  retry.** Don't use the RSVP's ID: on Notion a changed reply keeps the same ID, so Prowl could drop the
  second push as a repeat.

Prowl allows 1,000 requests an hour per IP address, far more than we need. No provider key is needed.

## The key

`PROWL_API_KEY`, read with `process.env`. **Having the key is the on switch**, so there is no feature
flag. To turn pushes off, remove it from Netlify and redeploy.

- Netlify: Functions scope, **Production only**, marked secret. Deploy previews then never push.
- Not in `.env.local`, `netlify.toml` or GitHub.
- `playwright.config.ts` sets it to an empty string, so a test run can't push even if a Mac has the key.

## Steps

1. **Sam:** make an API key on Prowl's website, named "sargaux.com", and add it to Netlify as above.
2. Write `src/lib/prowl.ts` and `tests/prowl-unit.spec.ts`, and add the spec to `tests/unit-specs.ts`.
3. Call it from `src/pages/api/rsvp.ts`, and blank the key in `playwright.config.ts`.
4. Add `PROWL_API_KEY` to the secrets list in `CLAUDE.md`. Bump the patch version (main is at 3.2.2 now).
5. Run `npm run typecheck`, `npm run build` and `npm test`, then open a draft PR.
6. **Sam:** before merging, start the site locally with the key set for that one run, and RSVP as a 🤖
   guest against the database on this Mac. Check the push arrives and the link opens the right guest.
7. After merging, check the Netlify function log at the first real RSVP.

## Tests

All in the unit spec, with a fake `fetch` and invented names:

- Text for: everyone coming, some coming, nobody coming, a changed reply (with who was coming before), one night,
  no room.
- Dietary needs and message text never appear in what is sent.
- No key means no request.
- Success, a 200 holding an error, a 4xx (no retry), a 5xx and a timeout (one retry, same
  `idempotency-key`). None of them throw.
- Two submissions use different `idempotency-key`s.
- The key and guest names never appear in the logs.

The existing RSVP API tests already cover that a submission still succeeds with pushes off.

## Left out

- **Margaux's phone.** Prowl accepts several keys in one request, so adding hers later is small.
- **Storing failed pushes to send later.** `/admin/rsvps` is the record; the push is a convenience.
