#!/usr/bin/env bash
# Only the checker and unit templates enter this disposable installation.
set -euo pipefail
context=$(mktemp -d)
image="server-check:$(basename "$context")"
cleanup() {
    docker image rm "$image" >/dev/null 2>&1 || true
    rm -rf -- "$context"
}
trap cleanup EXIT
mkdir "$context/scripts"
cp scripts/setup-server.{py,sh} "$context/scripts"
cp -R systemd "$context/"
mkdir -p "$context/deploy/claude-cli-update"
cp deploy/claude-cli-update/claude "$context/deploy/claude-cli-update/"
chmod -R a+rX "$context"
docker build --quiet -t "$image" -f - "$context" <<'DOCKER'
FROM ubuntu:24.04
RUN test ! -e /usr/bin/git && test ! -e /usr/bin/node && test ! -e /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3
COPY . /src
RUN git -C /src init -q && git -C /src add . && git -C /src -c user.name=Fixture -c user.email=fixture commit -qm fixture
WORKDIR /home/ubuntu
RUN chown -R ubuntu:ubuntu /src
USER ubuntu
RUN git clone --depth 1 -- file:///src board-source
WORKDIR /home/ubuntu/board-source
USER root
DOCKER

# No writable filesystem, network, board, real CLIs or secrets during the probe.
inspect() { docker run --rm --network none --read-only "$image" "$@"; }
out=$(inspect scripts/setup-server.sh --zone zone-a)
printf '%s\n' "$out"
grep -q '^ok platform ' <<< "$out"
grep -q '^missing node ' <<< "$out"
grep -q '^missing settings ' <<< "$out"
grep -q '^info codex-expiry .*10 days' <<< "$out"
grep -q '^missing release .*/opt/agent-board' <<< "$out"
grep -q '^missing directories .*/var/lib/agent-board/zone-a' <<< "$out"
grep -q '^missing settings .*/etc/agent-board/zone-a.env' <<< "$out"
for step in poller health timer; do grep -q "^missing $step .*/etc/systemd/system/agent-board-" <<< "$out"; done
for step in claude-login codex-login connectivity; do grep -q "^later $step waiting for " <<< "$out"; done
[[ "$out" != *" login --"* && "$out" != *"systemctl show"* && "$out" != *"baseline"* ]]
count=$(grep -c '^missing ' <<< "$out")
[[ "$(tail -1 <<< "$out")" == "next packages $count missing steps. See SETUP.md under 'board poller'." ]]
if grep -Ev '^(ok|missing|manual|later|info|next|unsupported|conflict|unknown) [a-z-]+ .+' <<< "$out"; then exit 1; fi
if inspect scripts/setup-server.sh --zone zone-a --apply; then exit 1; fi
if inspect scripts/setup-server.sh --zone ../bad; then exit 1; fi

# Test permissions and synthetic, non-working launchers in an isolated container.
docker run --rm --network none -i "$image" bash -eu <<'TEST'
arm=$(python3 -IBS -c 'import platform,runpy,sys
platform.machine = lambda: "aarch64"
sys.argv = ["scripts/setup-server.py", "--zone", "zone-a"]
runpy.run_path(sys.argv[0], run_name="__main__")')
[[ "$arm" == "unsupported platform "* ]]
grep -q '^missing node ' <<< "$arm"
(cd scripts && sh setup-server.sh --zone zone-a) | grep -q '^missing node '
mkdir -p /etc/systemd/system
install -m 644 systemd/* /etc/systemd/system/
mkdir -m 700 /etc/agent-board
printf 'fixture-must-stay-hidden\n' > /etc/agent-board/zone-a.env
chmod 600 /etc/agent-board/zone-a.env
chmod 755 /home/ubuntu
report=$(setpriv --reuid=ubuntu --regid=ubuntu --init-groups scripts/setup-server.sh --zone zone-a)
grep -q "^unknown settings can't tell without sudo" <<< "$report"
root=$(scripts/setup-server.sh --zone zone-a)
grep -q '^ok health ' <<< "$root"
grep -q '^unknown poller ' <<< "$root"
grep -q '^unknown timer ' <<< "$root"
grep -q '^ok settings ' <<< "$root"
[[ "$root$report" != *fixture-must-stay-hidden* ]]
printf '# changed\n' >> /etc/systemd/system/agent-board-health@.service
ln -s /tmp /opt/agent-board
chmod 644 /etc/agent-board/zone-a.env
changed=$(scripts/setup-server.sh --zone zone-a)
grep -q '^conflict health ' <<< "$changed"
grep -q '^conflict release ' <<< "$changed"
grep -q '^conflict settings ' <<< "$changed"
grep -q '^next release ' <<< "$changed"
TEST

# Exercise both login branches with dummy programs and no real accounts or sign-ins.
ready=$(docker run --rm --network none -i "$image" bash -eu <<'TEST'
mkdir -p /etc/agent-board /opt/agent-board/{scripts,src,claude/versions/1.2.3}
touch /opt/agent-board/scripts/{poller,wake,retry-after}.mjs /opt/agent-board/src/{rules,sessions}.mjs
mkdir -p /usr/include/node
cat > /usr/include/node/node_version.h <<'HEADER'
#define NODE_MAJOR_VERSION 22
#define NODE_MINOR_VERSION 19
#define NODE_PATCH_VERSION 0
HEADER
install -m 755 deploy/claude-cli-update/claude /usr/local/bin/claude
printf 'AGENT_BOARD_CLAUDE_BIN=/opt/agent-board/claude/versions/1.2.3/claude\n' > /etc/agent-board/claude-cli.env
modules=/opt/codex-cli/versions/1.2.3/node_modules
mkdir -p "$modules/.bin" "$modules/@openai/codex/bin"
ln -s versions/1.2.3 /opt/codex-cli/current
ln -s ../@openai/codex/bin/codex.js "$modules/.bin/codex"
ln -s /opt/codex-cli/current/node_modules/.bin/codex /usr/local/bin/codex
for target in /usr/bin/node /opt/agent-board/claude/versions/1.2.3/claude "$modules/@openai/codex/bin/codex.js"; do
    printf '#!/bin/sh\ntouch /unexpected-execution\n' > "$target"
    chmod 755 "$target"
done
before=$(scripts/setup-server.sh --zone zone-a)
grep -q '^later claude-login .*account' <<< "$before"
grep -q '^ok release .*version unknown' <<< "$before"
grep -q '^ok node /usr/bin/node' <<< "$before"
user=agent-board-zone-a
home=/var/lib/agent-board/zone-a
useradd -r -d "$home" -s /usr/sbin/nologin "$user"
mkdir -p /var/lib/agent-board
install -d -m 700 -o "$user" "$home" "$home/.claude-acct1" "$home/.codex"
python3 -IBS - <<'PY'
import runpy
report = runpy.run_path('scripts/setup-server.py')['report']
report.__globals__['packages'] = lambda: ("ok", "fixture")
report("zone-a")
PY
test ! -e /unexpected-execution
mkfifo /opt/agent-board/.deployed-sha
timeout 10 scripts/setup-server.sh --zone zone-a | grep -q '^conflict release '
TEST

)
grep -q '^manual claude-login .*TERM=.*claude auth login --claudeai' <<< "$ready"
grep -q '^manual codex-login .*codex login --device-auth' <<< "$ready"
