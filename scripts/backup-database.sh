#!/usr/bin/env bash
#
# Dumps the database and encrypts it on the way, so readable data never touches
# the disk. Only the private key, kept in 1Password, can open the result.
#
#   BACKUP_DATABASE_URL=… BACKUP_PUBLIC_KEY='ssh-rsa AAAA…' \
#     scripts/backup-database.sh backup.dump.cms
#
# Runs nightly in GitHub Actions, where logs are public: it never prints what
# pg_dump says, because its errors name the host. See docs/database-backups.md.
set -euo pipefail
umask 077

out=${1:?Usage: scripts/backup-database.sh <output file>}
: "${BACKUP_DATABASE_URL:?is not set}" "${BACKUP_PUBLIC_KEY:?is not set}"
# shellcheck source=scripts/lib/openssl.sh
source "$(dirname "$0")/lib/openssl.sh"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# 1Password makes SSH keys, but OpenSSL encrypts to a certificate, so wrap the public
# key in one. It is signed with a throwaway key: nothing checks who signed it.
printf '%s\n' "$BACKUP_PUBLIC_KEY" > "$work/key.pub"
if [[ $BACKUP_PUBLIC_KEY != 'ssh-rsa '* ]] ||
  ! ssh-keygen -e -m PKCS8 -f "$work/key.pub" > "$work/key.pem" 2>/dev/null ||
  ! "$OPENSSL" req -new -newkey rsa:2048 -nodes -subj /CN=throwaway -keyout "$work/throwaway.key" -out "$work/request.pem" 2>/dev/null ||
  ! "$OPENSSL" x509 -req -in "$work/request.pem" -signkey "$work/throwaway.key" -force_pubkey "$work/key.pem" \
    -days 1 -out "$work/certificate.pem" 2>/dev/null; then
  echo 'BACKUP_PUBLIC_KEY is not an RSA SSH public key (it must start with ssh-rsa).' >&2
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
