-- The login the MCP server uses. Whatever a bug or a tricked AI asks for, this login:
--   * cannot delete or empty anything;
--   * can add to audit_log, never change it;
--   * cannot see passkeys, sessions, sign-in links or OAuth tokens. The site checks
--     the caller's token with its own login before it uses this one;
--   * cannot approve or send a guest email. That takes a passkey.
--
-- Run as the database owner, from the repo root. Safe to run again, and needed again
-- after a migration that adds a table: tests/db-roles-db.spec.ts fails until the
-- table is listed here.
--   ROLE_PASSWORD='…' node --env-file=.env.local scripts/lib/pg.mjs NEON_LIVE_DIRECT_URL psql -v role=sargaux_mcp -f scripts/sql/mcp-role.sql
-- Leave ROLE_PASSWORD out to keep the current password.
-- Make it here, not in Neon's console: roles made there are administrators.
\set ON_ERROR_STOP on
\set QUIET on
\set password ''
\getenv password ROLE_PASSWORD
begin;

select format('create role %I login', :'role')
where not exists (select from pg_roles where rolname = :'role') \gexec
select format('alter role %I password %L', :'role', :'password') where :'password' <> '' \gexec
select format('grant connect on database %I to %I', current_database(), :'role') \gexec

-- Start from nothing, so this file is the whole truth.
revoke all on all tables in schema public from :"role";
grant usage on schema public to :"role";

grant select, insert, update on
  households, guests, days, events,
  rsvp_answers, rsvp_event_choices,
  budget_categories, vendors, expenses, payments, price_tiers, budget_assumptions,
  tasks, itinerary_items, planning_pages, file_links,
  gifts, gift_guests, seating_tables, seats,
  pending_changes
to :"role";

-- History: read and add. Notes on a submission are the one editable part.
grant select, insert on audit_log, rsvp_submissions to :"role";
grant update (notes) on rsvp_submissions to :"role";

-- The 2025 estimate is an archive; only its notes change.
grant select, update (notes, updated_at) on estimate_archive to :"role";

-- Names for "who did this". Not the WebAuthn handle, so name the columns when selecting.
grant select (id, name, guest_id, disabled_at) on admins to :"role";

-- Email: draft and test, never approve or send.
grant select on email_sends to :"role";
grant select, insert on email_drafts to :"role";
grant update (wedding, subject, body, recipient_guest_ids, content_hash, tested_hash, tested_at, updated_at, removed_at)
  on email_drafts to :"role";

-- Drizzle's inserts name every column, so column grants can't cover inserting a draft.
create or replace function refuse_self_approval() returns trigger language plpgsql as $$
begin
  raise exception 'A draft cannot be created already approved or sent' using errcode = 'insufficient_privilege';
end;
$$;
create or replace trigger email_drafts_no_self_approval before insert on email_drafts
  for each row when (
    current_user = :'role'
    and num_nonnulls(new.approved_hash, new.approved_at, new.approved_by_admin_id, new.send_started_at, new.send_finished_at) > 0
  )
  execute function refuse_self_approval();

commit;
