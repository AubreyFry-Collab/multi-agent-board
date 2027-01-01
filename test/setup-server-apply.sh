#!/usr/bin/env bash
# Never run the installer on the host. Only synthetic Git commits enter the image.
set -euo pipefail
context=$(mktemp -d)
image="server-install:$(basename "$context")"
cleanup() {
    docker image rm "$image" >/dev/null 2>&1 || true
    rm -rf -- "$context"
}
trap cleanup EXIT
mkdir "$context/scripts" "$context/src"
cp scripts/setup-server.{sh,py} scripts/{poller,wake,retry-after}.mjs "$context/scripts/"
cp src/{rules,sessions}.mjs "$context/src/"
cp -R systemd "$context/"
chmod -R a+rX "$context"
docker build --quiet -t "$image" -f - "$context" <<'DOCKER'
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3
COPY . /opt/board-source
WORKDIR /opt/board-source
RUN git init -q && git add . && git -c user.name=Fixture -c user.email=fixture commit -qm release
DOCKER

# With no network, all these cases must stop in preflight.
docker run --rm --network none -i "$image" bash -eu <<'TEST'
before=$(scripts/setup-server.sh --zone zone-a)
printf '%s\n' "$before"
grep -q '^missing packages ' <<< "$before"
grep -q '^missing node ' <<< "$before"
grep -q '^missing release ' <<< "$before"
if result=$(setpriv --reuid=ubuntu --regid=ubuntu --init-groups scripts/setup-server.sh --zone zone-a --apply 2>&1); then exit 1; fi
grep -q '^error preflight run --apply as the administrator' <<< "$result"
if result=$(flock /opt scripts/setup-server.sh --zone zone-a --apply 2>&1); then exit 1; fi
grep -q '^error preflight another installation holds the lock' <<< "$result"
ln -s /tmp /opt/agent-board
if scripts/setup-server.sh --zone zone-a --apply; then exit 1; fi
unlink /opt/agent-board
printf 'changed\n' >> scripts/wake.mjs
if scripts/setup-server.sh --zone zone-a --apply; then exit 1; fi
git restore -- scripts/wake.mjs
python3 -IBS - <<'PY'
import runpy
apply = runpy.run_path("scripts/setup-server.py")["apply"]
def bad_archive(path, maximum):
    if path.endswith(".txt"):
        return b"0" * 64 + b"  node-v24.1.0-linux-x64.tar.xz\n"
    return b"broken archive"
apply.__globals__["download"] = bad_archive
try:
    apply("zone-a")
except SystemExit as exc:
    assert "checksum mismatch" in str(exc), exc
else:
    raise AssertionError("bad archive accepted")
PY
test ! -e /opt/agent-board
test ! -e /usr/local/bin/node
test ! -e /usr/local/include/node
test ! -e /usr/bin/jq
TEST

docker run --rm -i "$image" bash -eu <<'TEST'
scripts/setup-server.sh --zone zone-a --apply
check() {
    test "$(git rev-parse HEAD)" = "$(cat /opt/agent-board/.deployed-sha)"
    for path in scripts/{poller,wake,retry-after}.mjs src/{rules,sessions}.mjs; do
        cmp "$path" "/opt/agent-board/$path"
    done
    test ! -e /etc/agent-board
    test ! -e /var/lib/agent-board
    test ! -e /etc/systemd/system/agent-board-poller@.service
    if id agent-board-zone-a >/dev/null 2>&1; then exit 1; fi
}
check
setpriv --reuid=ubuntu --regid=ubuntu --init-groups /usr/local/bin/node --version | grep '^v24\.'
after=$(scripts/setup-server.sh --zone zone-a)
for step in packages node release; do grep -q "^ok $step " <<< "$after"; done
grep -q '^next account ' <<< "$after"
snapshot() {
    find /opt/agent-board /usr/local/bin/node /usr/local/include/node -printf '%p %i %m %s %T@\n' | sort
}
first=$(snapshot)
again=$(scripts/setup-server.sh --zone zone-a --apply)
grep -q '^ok install nothing to do' <<< "$again"
[[ "$first" == "$(snapshot)" ]]
check
echo 'Repeated installation left the release and runtime unchanged'
git -c user.name=Fixture -c user.email=fixture commit --allow-empty -qm newer
if result=$(scripts/setup-server.sh --zone zone-a --apply 2>&1); then exit 1; fi
grep -q '^error preflight installed release differs, see docs/SERVER-CHECK.md under Upgrades' <<< "$result"
[[ "$first" == "$(snapshot)" ]]
TEST
