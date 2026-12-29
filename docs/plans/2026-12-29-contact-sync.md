# Contact sync: turned off

Decided by Sam on December 29, 2026. Part of `2026-12-28-notion-to-postgres.md`.

`scripts/sync-contacts.ts` and its daily workflow copied guests' names and emails from Notion into two
Resend lists, "NYC Guests" and "France Guests". Nothing on the site read them; they only mattered for a
Broadcast sent from Resend's own website. Both files are deleted, and the workflow stops when that
reaches `main`.

## Sending to everyone, from now on

Sam or Margaux asks Claude or ChatGPT, which works through the MCP server:

1. `draft_guest_email` writes it, for a `group` (attending, declined, awaiting reply, or all three) or
   for named guests. The group is worked out from the guest list at that moment.
2. `send_test_email` sends the exact email to Sam and Margaux only.
3. One of them opens the approval page, checks the text and the names, and approves with a passkey. No
   AI tool can do this step.
4. The page sends one email per person, at most two a second. Keep it open until it finishes.

Each guest gets their own email, so a couple sharing one address gets two.

**Two languages, two drafts.** A draft is in English or French. A group takes in only the people who see
the site in that language (Country France or Canada sees French), and the answer says how many are left
for the other draft. The greeting is "Dear {name}," or "Bonjour {name},". "Cher" and "Chère" would need a
gender, which we don't record. Sam or Margaux writes or approves the French.

## Left to do

- [x] Check for unsubscribes, which the site's own emails don't look at. December 29: none, among 98 New
      York and 88 France contacts.
- [ ] After the release, once Sam agrees: delete the two lists in Resend. Check for unsubscribes again
      first.
- [ ] After the release: remove the `RESEND_API_KEY` secret from GitHub if no other workflow uses it.
      Netlify still needs its own.
