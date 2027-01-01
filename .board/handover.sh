#!/usr/bin/env bash
# This file is the same in every project, and an update replaces it. So change nothing here. This project's own rules go into AGENTS.md.
# Publish one deliberately prepared handover. The Claude hooks never call this.
set -euo pipefail
export GIT_TERMINAL_PROMPT=0

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $# == 2 && ( $1 == claude1 || $1 == claude2 ) ]] ||
  fail 'Usage: .board/handover.sh claude1|claude2 FILE'
ref=refs/heads/handover/$1
[[ -f $2 && -s $2 && ! -L $2 ]] || fail 'Provide a nonempty handover file outside the checkout.'
file=$(realpath -- "$2")
cd -P -- "$(dirname -- "$0")/.."
[[ $(git rev-parse --show-toplevel) == "$PWD" ]] || fail 'Run the helper from a project checkout.'
[[ $file != "$PWD"/* ]] || fail 'Write the handover outside the checkout.'

# Keep remote diagnostics and local paths out of the handover report.
remote=$(git ls-remote --refs origin "$ref" 2>/dev/null) ||
  fail 'Could not check the handover branch on origin. Nothing pushed.'
parents=() old=''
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
# Unlike git commit, commit-tree doesn't sign by itself if the project's Git is set up for it.
sign=()
signs=$(git config --type=bool --get commit.gpgsign 2>/dev/null) || [[ $? == 1 ]] ||
  fail 'commit.gpgsign has an invalid value in this checkout. Nothing pushed.'
[[ $signs != true ]] || sign=(-S)
commit=$(git commit-tree "${sign[@]}" "$tree" "${parents[@]}" -m 'Update handover' 2>/dev/null) ||
  fail "Could not commit the handover. Check the project Git identity${sign:+ and the signing key}. Nothing pushed."
if ! answer=$(LC_ALL=C git push -q --no-follow-tags origin "$commit:$ref" 2>&1); then
  # Only this one reason is named. Everything else could show private details.
  if [[ $answer == *'must have verified signatures'* ]]; then
    todo='Set up commit signing in this checkout (commit.gpgsign), then run this again.'
    (( ! ${#sign[@]} )) || todo="This one was signed, so GitHub may not know the key or its email address."
    fail "GitHub accepts only commits with a verified signature on handover/$1. $todo Nothing pushed. Never force push."
  fi
  fail 'Handover push refused or unconfirmed. Check the remote branch. Never force push. Tell the operator once and continue.'
fi
printf 'Updated handover/%s (HANDOVER.md), saved as %s.\n' "$1" "$(git log -1 --format=%an "$commit")"
# A fresh cloud session has Claude's name, and the project may ask for another one. Only a hint, because a handover can't wait.
# The last handover counts, too: where GitHub squashes each pull request, a session's right name may be on no other commit.
known() {
  git log -100 --format=%ae 2>/dev/null || :  # A fresh checkout can have no commit yet.
  [[ -z $old ]] || git log -1 --format=%ae "$old"
}
[[ $'\n'$(known)$'\n' == *$'\n'"$(git log -1 --format=%ae "$commit")"$'\n'* ]] ||
  echo 'None of the last 100 commits here has this author. If the project asks for another one, set it in this checkout with git config user.name and user.email, and run this again.'
