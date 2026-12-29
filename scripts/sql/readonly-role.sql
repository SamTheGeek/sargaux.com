-- A login that can read everything and change nothing, for the nightly backup.
-- It reads secrets too (as hashes): a backup must be complete. Use it for nothing else.
--
-- Run as the database owner, from the repo root. Safe to run again.
--   ROLE_PASSWORD='…' node --env-file=.env.local scripts/lib/pg.mjs NEON_LIVE_DIRECT_URL psql -v role=sargaux_backup -f scripts/sql/readonly-role.sql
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

grant usage on schema public, drizzle to :"role";
grant select on all tables in schema public, drizzle to :"role";
grant select on all sequences in schema public, drizzle to :"role";
-- Tables added by later migrations, when the same owner runs them.
alter default privileges in schema public, drizzle grant select on tables to :"role";
alter default privileges in schema public, drizzle grant select on sequences to :"role";

commit;
