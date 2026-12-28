#!/usr/bin/env bash
# Puts pg_dump, pg_restore and psql 18 on a GitHub Actions runner, from Postgres's
# own package archive. The runner's older pg_dump refuses to read a newer server.
set -euo pipefail
sudo apt-get install -y -qq postgresql-common > /dev/null
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y > /dev/null
sudo apt-get install -y -qq postgresql-client-18 > /dev/null
echo /usr/lib/postgresql/18/bin >> "$GITHUB_PATH"
