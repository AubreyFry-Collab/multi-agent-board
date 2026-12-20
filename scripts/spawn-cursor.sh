#!/usr/bin/env bash
set -euo pipefail
unset TOKEN_ADMIN TOKEN_POLLER COS_WEBHOOK_SECRET GH_TOKEN
umask 077

scripts=${BASH_SOURCE[0]%/*}
[[ $scripts != "${BASH_SOURCE[0]}" ]] || scripts=.
exec node "$scripts/spawn-cursor.mjs" "$@"
