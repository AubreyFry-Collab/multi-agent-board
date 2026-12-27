#!/usr/bin/env bash
# Side-by-side Codex CLI updates for the project board host.
# Mirrors the Claude updater conventions in deploy/claude-cli-update/claude-cli-update.sh:
# one flock, private state, stable final status token, fixed journal diagnostics.
#
#   codex-cli-update.sh              discover, stage, scratch-test, promote
#   codex-cli-update.sh --check      read-only: versions, scratch sign-in, layout
#   codex-cli-update.sh --rollback   point back at the recorded previous version
#
# Never restarts agent-board-poller@* (it starts codex fresh on each wake).
set -Eeuo pipefail
set +x
set +a
umask 077

prefix=${CODEX_PREFIX:-/opt/codex-cli}
state_dir=${CODEX_STATE_DIR:-/var/lib/agent-board/codex-cli-update}
scratch_home=${CODEX_SCRATCH_HOME:-/var/lib/agent-board/codex-scratch}
scratch_user=${CODEX_SCRATCH_USER:?Set CODEX_SCRATCH_USER to a dedicated non-root service user}
live_link=${CODEX_LIVE_LINK:-/usr/local/bin/codex}
keep=${CODEX_KEEP_VERSIONS:-3}
npm_bin=${NPM:-npm}
pkg=@openai/codex

mode=${1:---${CODEX_UPDATE_MODE:-update}}
case $mode in --update|--check|--rollback) (( $# <= 1 )) || exit 2 ;; *) echo 'Usage: codex-cli-update.sh [--check|--rollback]' >&2; exit 2 ;; esac

scratch=$scratch_home/.codex
current_link=$prefix/current
versions=$prefix/versions
work='' reason='operation failed' finished=false switched=false txn_owned=false recovering=false
cur_ver='' cur_target='' cand_ver='' prev_ver='' prev_target=''

log() { echo "codex cli update: $*" >&2; }
fail() { reason=$2; exit "$1"; }

# Atomic symlink replacement: create beside the target, then rename over it.
relink() {
    local target=$1 link=$2 tmp
    tmp=$link.new.$$
    rm -f "$tmp"
    ln -s "$target" "$tmp" && mv -fT "$tmp" "$link"
}
version_of() {
    local out
    out=$(env -i HOME=/nonexistent CODEX_HOME=/nonexistent PATH="$PATH" timeout -k 2 20 "$1" --version 2>/dev/null) || return 1
    [[ $out =~ ([0-9]+\.[0-9]+\.[0-9]+) ]] || return 1
    printf '%s' "${BASH_REMATCH[1]}"
}
bin_of() { printf '%s' "$versions/$1/node_modules/.bin/codex"; }
have_version() { [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -x $(bin_of "$1") ]]; }

write_last_run() {
    local result=$1 at
    at=$(TZ=UTC date '+%Y-%m-%d %H:%M:%S %Z')
    jq -cn --arg at "$at" --arg result "$result" --arg mode "${mode#--}" \
        --arg current "$cur_ver" --arg candidate "$cand_ver" --arg previous "$prev_ver" \
        --arg detail "$reason" \
        '{at:$at, result:$result, mode:$mode, current:$current, candidate:$candidate, previous:$previous, detail:$detail}' \
        > "$state_dir/last-run.json.new" && chmod 600 "$state_dir/last-run.json.new" &&
        mv -fT "$state_dir/last-run.json.new" "$state_dir/last-run.json" || true
}

# Restore the recorded previous live target and current symlink.
restore_previous() {
    local ok=0
    recovering=true
    [[ -n $prev_target ]] || return 1
    relink "$prev_target" "$live_link" || ok=1
    if [[ -n $prev_ver ]] && have_version "$prev_ver"; then
        relink "versions/$prev_ver" "$current_link" || ok=1
    fi
    if (( ok == 0 )) && [[ $(version_of "$live_link" || true) != "$prev_ver" ]]; then ok=1; fi
    recovering=false
    return "$ok"
}

on_exit() {
    local rc=$?
    trap - EXIT TERM INT HUP
    set +e
    if ! $finished; then
        if $switched && ! $recovering; then
            if restore_previous; then
                log "$reason; rolled back to ${prev_ver:-unknown}"
                write_last_run CODEX_ROLLBACK
                echo CODEX_ROLLBACK
            else
                log "$reason; rollback incomplete; retry --rollback"
                write_last_run CODEX_FAILED
                echo CODEX_FAILED
            fi
        else
            $txn_owned && ! $switched && rm -rf "$state_dir/transaction"
            log "$reason"
            write_last_run CODEX_FAILED
            echo CODEX_FAILED
        fi
        (( rc != 0 )) || rc=3
    fi
    [[ -z $work ]] || rm -rf "$work"
    exit "$rc"
}

# The live codex must be runnable; record what it resolves to today.
load_current() {
    local live_home
    [[ $live_link == /* && -e $live_link ]] || return 1
    if [[ -L $live_link ]]; then cur_target=$(readlink "$live_link"); else cur_target=$live_link; fi
    cur_ver=$(version_of "$live_link") || return 1
    # Scratch must be its own directory, never the live board login.
    [[ -d $scratch_home && ! -L $scratch_home && -d $scratch && ! -L $scratch ]] || return 1
    live_home=$(getent passwd "$scratch_user" | cut -d: -f6) || return 1
    [[ $(realpath -m "$scratch") != $(realpath -m "$live_home/.codex") ]] || return 1
}

# Copy the version that is live today into the side-by-side store so rollback
# always has it, even when it was installed by a global npm install.
seed_current() {
    local real pkg_dir dest
    have_version "$cur_ver" && return 0
    real=$(readlink -f "$live_link") || return 1
    pkg_dir=$(dirname "$(dirname "$real")")
    [[ -f $pkg_dir/package.json && -f $pkg_dir/bin/codex.js ]] || return 1
    [[ $(jq -r .version "$pkg_dir/package.json") == "$cur_ver" ]] || return 1
    dest=$versions/$cur_ver
    (umask 022; install -d -m 755 "$prefix" "$versions" "$dest/node_modules/@openai" "$dest/node_modules/.bin") || return 1
    rm -rf "$dest/node_modules/@openai/codex.new"
    cp -a "$pkg_dir" "$dest/node_modules/@openai/codex.new" || return 1
    rm -rf "$dest/node_modules/@openai/codex"
    mv -T "$dest/node_modules/@openai/codex.new" "$dest/node_modules/@openai/codex" || return 1
    ln -sfn ../@openai/codex/bin/codex.js "$dest/node_modules/.bin/codex"
    chmod -R a+rX "$dest"
    [[ $(version_of "$(bin_of "$cur_ver")" || true) == "$cur_ver" ]]
}

stage_candidate() {
    local dest=$versions/$cand_ver
    if have_version "$cand_ver" && [[ $(version_of "$(bin_of "$cand_ver")" || true) == "$cand_ver" ]]; then return 0; fi
    (umask 022; install -d -m 755 "$prefix" "$versions" "$dest") || return 1
    (umask 022; timeout -k 10 900 "$npm_bin" install --prefix "$dest" --no-audit --no-fund "$pkg@$cand_ver") >/dev/null 2>&1 || return 1
    chmod -R a+rX "$dest"
    have_version "$cand_ver" && [[ $(version_of "$(bin_of "$cand_ver")" || true) == "$cand_ver" ]]
}

scratch_run() {
    local phase=$1
    shift
    (
        # Login status can report success on stderr. Keep version and ping stdout-only.
        if [[ $phase == auth ]]; then exec 2>&1; fi
        cd "$work" && env -i PATH="$PATH" LANG=C.UTF-8 \
        "${SYSTEMD_RUN:-systemd-run}" --scope --quiet --collect --expand-environment=no \
        --unit="codex-cli-scratch-$run_id-$phase.scope" --property=RuntimeMaxSec=180 \
        runuser -u "$scratch_user" -- env -i HOME="$scratch_home" CODEX_HOME="$scratch" \
        LANG=C.UTF-8 SHELL=/bin/bash PATH="$PATH" \
        timeout -k 5 "${SCRATCH_TIMEOUT:-90}" "$@") > "$work/$phase.out" 2>/dev/null < /dev/null
}

scratch_tests() {
    local bin=$1
    scratch_run version "$bin" --version || fail 4 'staged version check failed'
    grep -Eq "(^|[[:space:]])${cand_ver//./\\.}([[:space:]]|$)" "$work/version.out" || fail 4 'staged version mismatch'
    scratch_run auth "$bin" login status || fail 4 'scratch login status failed'
    grep -Eq '^Logged in([[:space:]]|$)' "$work/auth.out" || fail 4 'scratch login is not signed in'
    scratch_run ping timeout -k 5 60 "$bin" exec --skip-git-repo-check 'Reply with exactly PONG' || fail 4 'scratch ping failed'
    grep -Eq '^[[:space:]]*PONG[[:space:]]*$' "$work/ping.out" || fail 4 'scratch ping did not answer PONG'
}

prune_versions() {
    local dir ver n=0
    for dir in "$versions"/*; do
        [[ -d $dir && ! -L $dir ]] || continue
        ver=${dir##*/}
        [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
        printf '%s\n' "$ver"
    done | sort -Vr | while read -r ver; do
        n=$((n + 1))
        (( n <= keep )) && continue
        [[ $ver == "$cur_ver" || $ver == "$prev_ver" || $ver == "$cand_ver" ]] && continue
        rm -rf "${versions:?}/$ver"
    done
}

if [[ $mode != --check ]]; then
    install -d -m 700 "$state_dir" || { echo CODEX_FAILED; exit 3; }
    exec 9>>"$state_dir/lock" || { echo CODEX_FAILED; exit 3; }
    flock -n 9 || { echo CODEX_UPDATE_BUSY; exit 3; }
    trap on_exit EXIT
    trap 'exit 143' TERM
    trap 'exit 130' INT
    trap 'exit 129' HUP
fi

if ! load_current; then
    if [[ $mode == --check ]]; then echo CODEX_FAILED; exit 3; fi
    fail 3 'invalid live codex or scratch configuration'
fi

if [[ $mode == --rollback ]]; then
    [[ -f $state_dir/previous ]] || fail 3 'no previous version recorded'
    IFS='|' read -r prev_ver prev_target < "$state_dir/previous" || true
    [[ $prev_ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -n $prev_target ]] || fail 3 'invalid rollback record'
    if [[ $prev_target == "$versions/"* ]]; then
        have_version "$prev_ver" || fail 3 'previous version unavailable'
        prev_target=$(bin_of "$prev_ver")
    else
        [[ -e $prev_target ]] || fail 3 'previous codex target unavailable'
    fi
    switched=true
    restore_previous || fail 5 'rollback verification failed'
    switched=false
    printf '%s\n' "$cur_ver" > "$state_dir/hold"
    rm -rf "$state_dir/transaction"
    cur_ver=$prev_ver
    reason='manual rollback'
    finished=true
    write_last_run CODEX_ROLLBACK
    echo CODEX_ROLLBACK
    exit 0
fi

if [[ $mode != --check && -d $state_dir/transaction ]]; then fail 3 'unfinished promotion; run --rollback first'; fi

cand_ver=$("$npm_bin" view "$pkg" version 2>/dev/null | tr -d '[:space:]') || cand_ver=''
[[ $cand_ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    if [[ $mode == --check ]]; then echo CODEX_FAILED; exit 3; fi
    fail 3 'release discovery failed'
}

if [[ $mode == --check ]]; then
    login='not signed in'
    if [[ -f $scratch/auth.json ]]; then login='credentials present; authentication unverified (read-only check)'; fi
    layout=npm-global
    [[ $(readlink -f "$live_link") == $(realpath -m "$prefix")/* ]] && layout=side-by-side
    printf 'current=%s; candidate=%s; live=%s; scratch=%s\n' "$cur_ver" "$cand_ver" "$layout" "$login"
    echo CODEX_CHECKED
    exit 0
fi

newer=false
newest=$(printf '%s\n%s\n' "$cand_ver" "$cur_ver" | sort -V | tail -n 1)
[[ $newest == "$cand_ver" && $cand_ver != "$cur_ver" ]] && newer=true
if $newer && [[ -f $state_dir/hold ]]; then
    held=$(tr -d '[:space:]' < "$state_dir/hold")
    if [[ $held == "$cand_ver" ]]; then
        log "candidate $cand_ver is held after rollback"
        newer=false
    fi
fi

# Seed the live version into the store even when nothing is newer, so the
# first promotion and any later rollback always have it.
reason='cannot preserve the current version'
seed_current || fail 3 "$reason"

if ! $newer; then
    reason='no newer release'
    finished=true
    write_last_run CODEX_UP_TO_DATE
    echo CODEX_UP_TO_DATE
    exit 0
fi

[[ -f $scratch/auth.json ]] || fail 3 'scratch login missing; sign in before updating'
work=$(mktemp -d "${TMPDIR:-/tmp}/codex-cli-update.XXXXXX")
chmod 711 "$work"
run_id=$(date +%s)-$$

reason='candidate install failed'
stage_candidate || fail 3 "$reason"
scratch_tests "$(bin_of "$cand_ver")"

# Record the exact live target before switching, for rollback and recovery.
reason='cannot record the previous version'
prev_ver=$cur_ver
prev_target=$cur_target
if [[ $prev_target != /* ]]; then
    prev_target=$(realpath -m "$(dirname "$live_link")/$prev_target")
fi
mkdir "$state_dir/transaction"
txn_owned=true
printf '%s|%s\n' "$prev_ver" "$prev_target" > "$state_dir/transaction/before"

reason='promotion failed'
switched=true
relink "versions/$cand_ver" "$current_link" || fail 5 "$reason"
relink "$current_link/node_modules/.bin/codex" "$live_link" || fail 5 "$reason"
[[ $(version_of "$live_link" || true) == "$cand_ver" ]] || fail 5 'promoted codex version mismatch'
[[ $(readlink -f "$live_link") == $(realpath "$versions/$cand_ver")/* ]] || fail 5 'live codex does not resolve into the side-by-side store'

printf '%s|%s\n' "$prev_ver" "$prev_target" > "$state_dir/previous.new"
mv -fT "$state_dir/previous.new" "$state_dir/previous"
rm -rf "$state_dir/transaction"
switched=false
rm -f "$state_dir/hold"
prune_versions || true
prev_ver=$cur_ver
cur_ver=$cand_ver
reason="promoted $prev_ver -> $cand_ver"
finished=true
write_last_run CODEX_UPDATED
echo "codex verified $cand_ver" >&2
echo CODEX_UPDATED
