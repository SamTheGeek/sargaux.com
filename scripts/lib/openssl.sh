# Sourced by the backup scripts: sets OPENSSL to OpenSSL 3 or newer.
# macOS ships LibreSSL, which can't do authenticated encryption of files.
OPENSSL=''
for candidate in openssl /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl; do
  case "$("$candidate" version 2>/dev/null)" in
    'OpenSSL '[3-9]*) OPENSSL=$candidate; break ;;
  esac
done
if [[ -z $OPENSSL ]]; then
  echo 'OpenSSL 3 or newer is needed. On a Mac: brew install openssl@3' >&2
  exit 1
fi
