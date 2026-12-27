#!/usr/bin/env bash
set -euo pipefail
unset TOKEN_ADMIN TOKEN_POLLER COS_WEBHOOK_SECRET
# Cursor agents use their own GitHub connection. Drop every GitHub token, whatever its name.
while IFS= read -r name; do
  case $name in GH_TOKEN|*GITHUB_TOKEN) unset "$name" ;; esac
done < <(compgen -e)
umask 077

scripts=${BASH_SOURCE[0]%/*}
[[ $scripts != "${BASH_SOURCE[0]}" ]] || scripts=.
exec node "$scripts/spawn-cursor.mjs" "$@"
