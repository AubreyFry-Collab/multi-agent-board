#!/usr/bin/env bash
# Publish one deliberately prepared handover. The Claude hooks never call this.
set -euo pipefail
export GIT_TERMINAL_PROMPT=0

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $# == 2 && ( $1 == claude1 || $1 == claude2 ) ]] ||
  fail 'Usage: scripts/handover.sh claude1|claude2 FILE'
ref=refs/heads/handover/$1
[[ -f $2 && -s $2 && ! -L $2 ]] || fail 'Provide a nonempty handover file outside the checkout.'
file=$(realpath -- "$2")
cd -P -- "$(dirname -- "$0")/.."
[[ $(git rev-parse --show-toplevel) == "$PWD" ]] || fail 'Run the helper from a project checkout.'
[[ $file != "$PWD"/* ]] || fail 'Write the handover outside the checkout.'

# Keep remote diagnostics and local paths out of the handover report.
remote=$(git ls-remote --refs origin "$ref" 2>/dev/null) ||
  fail 'Could not check the handover branch on origin. Nothing pushed.'
parents=()
if [[ -n $remote ]]; then
  old=${remote%%$'\t'*}
  [[ $remote == "$old"$'\t'"$ref" && $old =~ ^[0-9a-f]+$ ]] ||
    fail 'Unexpected handover branch response.'
  git fetch -q --no-tags --no-write-fetch-head --no-recurse-submodules origin "$old" 2>/dev/null ||
    fail 'Could not fetch the existing handover. Nothing pushed.'
  files=$(git ls-tree "$old")
  [[ $files == "100644 blob "*$'\t'HANDOVER.md && $files != *$'\n'* ]] ||
    fail 'The existing branch must contain only HANDOVER.md. Nothing pushed.'
  parents=(-p "$old")
fi

# Make a one-file commit without changing HEAD, the index or working files.
blob=$(git hash-object -w --stdin < "$file")
tree=$(printf '100644 blob %s\tHANDOVER.md\n' "$blob" | git mktree)
commit=$(git commit-tree "$tree" "${parents[@]}" -m 'Update handover' 2>/dev/null) ||
  fail 'Could not commit the handover. Check the project Git identity.'
git push -q --no-follow-tags origin "$commit:$ref" 2>/dev/null ||
  fail 'Handover push refused or unconfirmed. Check the remote branch. Never force push. Tell the operator once and continue.'
printf 'Updated handover/%s (HANDOVER.md).\n' "$1"
