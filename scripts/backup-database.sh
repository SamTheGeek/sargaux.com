#!/usr/bin/env bash
#
# Dumps the database and encrypts it on the way, so readable data never touches
# the disk. Only the private key, kept in 1Password, can open the result.
#
#   BACKUP_DATABASE_URL=… BACKUP_CERTIFICATE="$(cat backup-certificate.pem)" \
#     scripts/backup-database.sh backup.dump.cms
#
# Runs nightly in GitHub Actions, where logs are public: it never prints what
# pg_dump says, because its errors name the host. See docs/database-backups.md.
set -euo pipefail
umask 077

out=${1:?Usage: scripts/backup-database.sh <output file>}
: "${BACKUP_DATABASE_URL:?is not set}" "${BACKUP_CERTIFICATE:?is not set}"
# shellcheck source=scripts/lib/openssl.sh
source "$(dirname "$0")/lib/openssl.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '%s\n' "$BACKUP_CERTIFICATE" > "$work/certificate.pem"
if ! "$OPENSSL" x509 -in "$work/certificate.pem" -noout 2>/dev/null; then
  echo 'BACKUP_CERTIFICATE is not a certificate.' >&2
  exit 1
fi

export BACKUP_DATABASE_URL
if ! node "$(dirname "$0")/lib/pg.mjs" BACKUP_DATABASE_URL pg_dump --format=custom --no-password 2>"$work/errors" |
  "$OPENSSL" cms -encrypt -binary -stream -aes-256-gcm -outform DER -out "$out" "$work/certificate.pem" 2>>"$work/errors"; then
  rm -f "$out"
  echo 'The backup failed. The reason is hidden because it can name the database host.' >&2
  echo 'To see it, run pg_dump on your Mac with the backup login (docs/database-backups.md).' >&2
  exit 1
fi
echo "Encrypted backup written ($(wc -c < "$out" | tr -d ' ') bytes)."
