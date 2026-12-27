#!/usr/bin/env bash
# Side-by-side Claude Code CLI updates for the project board host.
# Mirrors the Codex updater conventions in deploy/codex-cli-update/codex-cli-update.sh:
# one flock, private state, stable final status token, fixed journal diagnostics.
#
#   claude-cli-update.sh              discover, download + verify, install side by side, pin
#   claude-cli-update.sh --check      read-only: pinned version, latest release, layout
#   claude-cli-update.sh --rollback   pin the recorded previous version again
#
# The pin is /etc/agent-board/claude-cli.env (AGENT_BOARD_CLAUDE_BIN=<binary path>),
# read by the /usr/local/bin/claude wrapper (deploy/claude-cli-update/claude). Versions live in
# /opt/agent-board/claude/versions/<ver>/claude.
#
# Verification is a version + binary smoke check only (no model or API call, no login
# needed): the new binary must report the candidate version, and the wrapper must
# report it too, both as root and as a agent-board zone user.
# Never restarts agent-board-poller@* (it starts claude fresh on each wake).
set -Eeuo pipefail
set +x
set +a
umask 077

prefix=${CLAUDE_PREFIX:-/opt/agent-board/claude}
state_dir=${CLAUDE_STATE_DIR:-/var/lib/agent-board/claude-cli-update}
env_file=${CLAUDE_ENV_FILE:-/etc/agent-board/claude-cli.env}
wrapper=${CLAUDE_WRAPPER:-/usr/local/bin/claude}
smoke_user=${CLAUDE_SMOKE_USER:?Set CLAUDE_SMOKE_USER to a dedicated non-root service user}
repo=${CLAUDE_RELEASE_URL:-https://downloads.claude.ai/claude-code-releases}
key_url=${CLAUDE_SIGNING_KEY_URL:-https://downloads.claude.ai/keys/claude-code.asc}
key_pin=31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE

mode=${1:---${CLAUDE_UPDATE_MODE:-update}}
case $mode in --update|--check|--rollback) (( $# <= 1 )) || exit 2 ;; *) echo 'Usage: claude-cli-update.sh [--check|--rollback]' >&2; exit 2 ;; esac

versions=$prefix/versions
work='' reason='operation failed' finished=false switched=false
cur_ver='' cur_bin='' cand_ver='' prev_ver=''

log() { echo "claude cli update: $*" >&2; }
fail() { reason=$2; exit "$1"; }

bin_of() { printf '%s' "$versions/$1/claude"; }
have_version() { [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -x $(bin_of "$1") ]]; }
version_of() {
    local out
    out=$(env -i HOME=/nonexistent PATH="$PATH" DISABLE_AUTOUPDATER=1 timeout -k 2 30 "$1" --version 2>/dev/null) || return 1
    [[ $out =~ ([0-9]+\.[0-9]+\.[0-9]+) ]] || return 1
    printf '%s' "${BASH_REMATCH[1]}"
}
fetch() {
    # Public distribution only; no credentials or installer code is executed.
    curl -q --fail --silent --show-error --location --proto '=https' --connect-timeout 10 --max-time 300 "$1" 2>/dev/null
}

# Read the pinned binary path from the env file without sourcing it.
pinned_bin() {
    local key v=''
    [[ -f $env_file && -r $env_file ]] || return 1
    for key in AGENT_BOARD_CLAUDE_BIN CLAUDE_BIN; do
        v=$(sed -n "s/^[[:space:]]*$key=//p" "$env_file" | tail -n 1 | sed 's/^"//; s/"$//')
        [[ -n $v ]] && break
    done
    [[ $v == /* ]] || return 1
    [[ -d $v ]] && v=$v/claude
    printf '%s' "$v"
}

# Atomically rewrite the pin (root-owned 0644: it holds only a binary path).
write_pin() {
    local bin=$1 tmp=$env_file.new.$$
    [[ $bin =~ ^/[A-Za-z0-9/._-]+$ ]] || return 1
    rm -f "$tmp"
    printf '# Pinned Claude Code CLI binary for /usr/local/bin/claude (managed by claude-cli-update.sh). No secrets.\nAGENT_BOARD_CLAUDE_BIN=%s\n' "$bin" > "$tmp" || return 1
    chown root:root "$tmp" 2>/dev/null || [[ $(id -u) != 0 ]] || return 1
    chmod 0644 "$tmp" || return 1
    mv -fT "$tmp" "$env_file"
}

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

# The wrapper must resolve to the expected version for root and for a zone user.
wrapper_ok() {
    local want=$1 got
    got=$(env -i HOME=/nonexistent PATH="/usr/local/bin:$PATH" DISABLE_AUTOUPDATER=1 timeout -k 2 30 "$wrapper" --version 2>/dev/null) || return 1
    [[ $got == "$want "* ]] || return 1
    if [[ $(id -u) == 0 ]] && id "$smoke_user" >/dev/null 2>&1; then
        got=$(runuser -u "$smoke_user" -- env -i HOME=/nonexistent PATH="/usr/local/bin:$PATH" DISABLE_AUTOUPDATER=1 timeout -k 2 30 "$wrapper" --version 2>/dev/null) || return 1
        [[ $got == "$want "* ]] || return 1
    fi
}

restore_previous() {
    have_version "$cur_ver" || return 1
    write_pin "$(bin_of "$cur_ver")" || return 1
    [[ $(version_of "$(bin_of "$cur_ver")" || true) == "$cur_ver" ]] || return 1
    wrapper_ok "$cur_ver"
}

on_exit() {
    local rc=$?
    trap - EXIT TERM INT HUP
    set +e
    if ! $finished; then
        if $switched; then
            if restore_previous; then
                log "$reason; rolled back to ${cur_ver:-unknown}"
                prev_ver=$cur_ver
                write_last_run CLAUDE_ROLLBACK
                echo CLAUDE_ROLLBACK
            else
                log "$reason; rollback incomplete; retry --rollback"
                write_last_run CLAUDE_FAILED
                echo CLAUDE_FAILED
            fi
        else
            log "$reason"
            write_last_run CLAUDE_FAILED
            echo CLAUDE_FAILED
        fi
        (( rc != 0 )) || rc=3
    fi
    [[ -z $work ]] || rm -rf "$work"
    exit "$rc"
}

# Keep the current and previous versions only.
prune_versions() {
    local dir ver
    for dir in "$versions"/*; do
        [[ -d $dir && ! -L $dir ]] || continue
        ver=${dir##*/}
        [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
        [[ $ver == "$cur_ver" || $ver == "$prev_ver" ]] && continue
        rm -rf "${versions:?}/$ver"
    done
}

load_previous() {
    prev_ver=''
    [[ -f $state_dir/previous ]] && prev_ver=$(tr -d '[:space:]' < "$state_dir/previous")
    [[ $prev_ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || prev_ver=''
}

if [[ $mode != --check ]]; then
    install -d -m 700 "$state_dir" || { echo CLAUDE_FAILED; exit 3; }
    exec 9>>"$state_dir/lock" || { echo CLAUDE_FAILED; exit 3; }
    flock -n 9 || { echo CLAUDE_UPDATE_BUSY; exit 3; }
    trap on_exit EXIT
    trap 'exit 143' TERM
    trap 'exit 130' INT
    trap 'exit 129' HUP
fi

load_previous
if ! cur_bin=$(pinned_bin) || [[ ! -x $cur_bin ]] || ! cur_ver=$(version_of "$cur_bin"); then
    if [[ $mode == --check ]]; then echo CLAUDE_FAILED; exit 3; fi
    fail 3 'invalid pinned claude binary or env file'
fi

if [[ $mode == --rollback ]]; then
    [[ -n $prev_ver ]] || fail 3 'no previous version recorded'
    have_version "$prev_ver" || fail 3 'previous version unavailable'
    target=$prev_ver
    switched=true
    write_pin "$(bin_of "$target")" || fail 5 'rollback pin failed'
    [[ $(version_of "$(bin_of "$target")" || true) == "$target" ]] && wrapper_ok "$target" || fail 5 'rollback verification failed'
    switched=false
    printf '%s\n' "$cur_ver" > "$state_dir/previous.new" && mv -fT "$state_dir/previous.new" "$state_dir/previous"
    printf '%s\n' "$cur_ver" > "$state_dir/hold"
    prev_ver=$cur_ver
    cur_ver=$target
    reason='manual rollback'
    finished=true
    write_last_run CLAUDE_ROLLBACK
    echo CLAUDE_ROLLBACK
    exit 0
fi

cand_ver=$(fetch "$repo/latest" | tr -d '[:space:]') || cand_ver=''
[[ $cand_ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    if [[ $mode == --check ]]; then echo CLAUDE_FAILED; exit 3; fi
    fail 3 'release discovery failed'
}

if [[ $mode == --check ]]; then
    layout=external
    [[ $(realpath -m "$cur_bin") == $(realpath -m "$versions")/* ]] && layout=side-by-side
    printf 'current=%s; candidate=%s; previous=%s; layout=%s\n' "$cur_ver" "$cand_ver" "${prev_ver:-none}" "$layout"
    echo CLAUDE_CHECKED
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

if ! $newer; then
    prune_versions || true
    reason='no newer release'
    finished=true
    write_last_run CLAUDE_UP_TO_DATE
    echo CLAUDE_UP_TO_DATE
    exit 0
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/claude-cli-update.XXXXXX")
chmod 711 "$work"

# Download the signed manifest and the platform binary; verify signature and checksum.
reason='candidate download or signature verification failed'
case $(uname -m) in x86_64) platform=linux-x64 ;; aarch64|arm64) platform=linux-arm64 ;; *) fail 3 'unsupported platform' ;; esac
fetch "$repo/$cand_ver/manifest.json" > "$work/manifest.json" || fail 3 "$reason"
fetch "$repo/$cand_ver/manifest.json.sig" > "$work/manifest.json.sig" || fail 3 "$reason"
fetch "$key_url" > "$work/signing.asc" || fail 3 "$reason"
install -d -m 700 "$work/gpg"
fingerprint=$(gpg --batch --homedir "$work/gpg" --with-colons --import-options show-only --import "$work/signing.asc" 2>/dev/null |
    awk -F: '$1 == "fpr" { print $10; exit }')
[[ $fingerprint == "$key_pin" ]] || fail 3 'release signing key mismatch'
gpg --batch --homedir "$work/gpg" --import "$work/signing.asc" >/dev/null 2>&1
status=$(gpg --batch --homedir "$work/gpg" --status-fd 1 --verify "$work/manifest.json.sig" "$work/manifest.json" 2>/dev/null) || fail 3 'candidate signature verification failed'
awk -v pin="$key_pin" '$2=="VALIDSIG" && $NF==pin { found=1 } END { exit found ? 0 : 1 }' <<<"$status" || fail 3 'candidate signature verification failed'
checksum=$(jq -er --arg p "$platform" --arg v "$cand_ver" \
    'select(.version == $v) | .platforms[$p].checksum | select(test("^[a-f0-9]{64}$"))' "$work/manifest.json") || fail 3 'candidate checksum missing from manifest'
fetch "$repo/$cand_ver/$platform/claude" > "$work/candidate" || fail 3 "$reason"
[[ $(sha256sum "$work/candidate" | cut -d' ' -f1) == "$checksum" ]] || fail 3 'candidate checksum mismatch'

reason='candidate install failed'
dest=$(bin_of "$cand_ver")
(umask 022; install -d -m 755 "$prefix" "$versions" "$versions/$cand_ver") || fail 3 "$reason"
if [[ -e $dest ]] && cmp -s "$work/candidate" "$dest"; then
    chmod 555 "$dest"
else
    install -m 555 "$work/candidate" "$dest.new" && mv -fT "$dest.new" "$dest" || fail 3 "$reason"
fi
chmod -R a+rX "$prefix"
[[ $(version_of "$dest" || true) == "$cand_ver" ]] || fail 3 'staged version check failed'

# Make sure the version that is live today is kept in the store for rollback.
reason='cannot preserve the current version'
if ! have_version "$cur_ver"; then
    (umask 022; install -d -m 755 "$versions" "$versions/$cur_ver") || fail 3 "$reason"
    install -m 555 "$cur_bin" "$(bin_of "$cur_ver").new" && mv -fT "$(bin_of "$cur_ver").new" "$(bin_of "$cur_ver")" || fail 3 "$reason"
    [[ $(version_of "$(bin_of "$cur_ver")" || true) == "$cur_ver" ]] || fail 3 "$reason"
fi

reason='cannot record the previous version'
printf '%s\n' "$cur_ver" > "$state_dir/previous.new" && mv -fT "$state_dir/previous.new" "$state_dir/previous" || fail 3 "$reason"

reason='promotion failed'
switched=true
write_pin "$dest" || fail 5 "$reason"
[[ $(version_of "$dest" || true) == "$cand_ver" ]] || fail 5 'promoted claude version mismatch'
wrapper_ok "$cand_ver" || fail 5 'wrapper does not run the promoted version'
[[ $(pinned_bin) == "$dest" ]] || fail 5 'pin does not point at the promoted version'
switched=false
rm -f "$state_dir/hold"
prev_ver=$cur_ver
cur_ver=$cand_ver
prune_versions || true
reason="promoted $prev_ver -> $cand_ver"
finished=true
write_last_run CLAUDE_UPDATED
echo "claude verified $cand_ver" >&2
echo CLAUDE_UPDATED
