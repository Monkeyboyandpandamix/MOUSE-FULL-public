#!/bin/bash
# Fails if credentials or runtime data are tracked by git (npm run check:secrets).
# Run it before every push: it is the check the removed CI workflow ran.
set -u
cd "$(dirname "$0")/.." || exit 1
status=0

# Runtime data and .env: accounts, sessions, generated passwords, signing keys.
if git ls-files | grep -E '^data/' | grep -v '^data/\.gitkeep$' || git ls-files | grep -E '^\.env$'; then
  echo "Runtime data and .env must not be committed (listed above)." >&2
  status=1
fi

# A real PEM key body, or a service-account JSON with a key in it (SEC-SAKEY).
# Test fixtures build fake keys at run time, so they do not match.
if git grep -I -l -E -e '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----[A-Za-z0-9+/=\\ ]{40}' -e '"private_key": *"-----BEGIN'; then
  echo "Private key material must not be committed (files listed above)." >&2
  status=1
fi

[ "$status" -eq 0 ] && echo "No committed credentials or runtime data found."
exit "$status"
