#!/usr/bin/env bash
#
# Restores an encrypted backup into an EMPTY database, then prints row counts.
#
#   createdb sargaux_restore
#   RESTORE_DATABASE_URL=postgresql://localhost/sargaux_restore \
#     scripts/restore-backup.sh backup.dump.cms 'op://Private/Sargaux backup/private key'
#
# The key is a 1Password reference, read with the `op` command and Touch ID and never
# saved to disk, or a PKCS#8 key file.
#
# Refuses a database that has tables, and any database that is not on this
# machine unless --remote is given. See docs/database-backups.md.
set -euo pipefail
umask 077

remote=no
if [[ ${1:-} == --remote ]]; then remote=yes; shift; fi
backup=${1:?Usage: scripts/restore-backup.sh [--remote] <backup file> <1Password reference or key file>}
key=${2:?Usage: scripts/restore-backup.sh [--remote] <backup file> <1Password reference or key file>}
: "${RESTORE_DATABASE_URL:?is not set}"
# shellcheck source=scripts/lib/openssl.sh
source "$(dirname "$0")/lib/openssl.sh"

export RESTORE_DATABASE_URL
on_database() { node "$(dirname "$0")/lib/pg.mjs" RESTORE_DATABASE_URL "$@"; }
query() { on_database psql --no-psqlrc --tuples-only --no-align --set ON_ERROR_STOP=1 --command "$1"; }

# Asks the server instead of reading the address, which can be written many ways.
if [[ $remote == no && $(query "select coalesce(host(inet_server_addr()) in ('127.0.0.1', '::1'), true)") != t ]] &&
  [[ ! $RESTORE_DATABASE_URL =~ ^postgres(ql)?://([^@/]*@)?(localhost|127\.0\.0\.1)(:[0-9]+)?/[^?]*$ ]]; then
  echo 'That database is not on this machine. Add --remote if you mean it.' >&2
  exit 1
fi
if [[ $(query "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')") != 0 ]]; then
  echo 'That database already has tables. Restore into a new, empty one.' >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Decrypted in full first: a damaged file is only detected at its end.
if [[ $key == op://* ]]; then
  # Read first, so a refusal here isn't mistaken for a wrong key. `tr`: some versions add carriage returns.
  secret=$(op read "$key" | tr -d '\r') || { echo 'Could not read that key from 1Password.' >&2; exit 1; }
else
  secret=$(cat "$key")
fi
if [[ $secret == *'BEGIN OPENSSH'* ]]; then
  echo 'That key is in OpenSSH format. Export it from 1Password as PKCS#8 instead.' >&2
  exit 1
fi
# printf is built into bash, so the key never appears in the list of running programs.
if ! "$OPENSSL" cms -decrypt -binary -inform DER -in "$backup" -inkey <(printf '%s\n' "$secret") -out "$work/dump" 2>/dev/null; then
  echo 'Could not decrypt it: the wrong private key, or a damaged file.' >&2
  exit 1
fi

# Owners and logins belong to the old server; scripts/sql/ makes the logins again.
on_database pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --dbname='{database}' "$work/dump"

echo 'Restored. Rows per table:'
query "select format('  %-24s %s', tablename,
         (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', tablename), false, true, '')))[1])
       from pg_tables where schemaname = 'public' order by tablename"
