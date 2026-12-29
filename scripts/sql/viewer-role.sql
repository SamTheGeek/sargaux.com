-- The login behind the parents' Claude and ChatGPT. It reads the five `viewer_…` views
-- and nothing else: no table, and no change of any kind. The views are in
-- src/db/schema.ts, and decide what the parents can ever be shown.
--
-- Run as the database owner, from the repo root. Safe to run again, and needed again
-- after a migration that adds or recreates one of the views.
--   ROLE_PASSWORD='…' node --env-file=.env.local scripts/lib/pg.mjs NEON_LIVE_DIRECT_URL psql -v role=sargaux_viewer -f scripts/sql/viewer-role.sql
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
-- Belt and braces: even a grant made by mistake later starts out read-only.
alter role :"role" set default_transaction_read_only = on;

-- Start from nothing, so this file is the whole truth.
revoke all on all tables in schema public from :"role";
grant usage on schema public to :"role";
grant select on viewer_guests, viewer_answers, viewer_event_choices, viewer_events, viewer_nights to :"role";

commit;
