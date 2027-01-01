"""Offline inspection by default. Explicit --apply installs only poller prerequisites."""
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys

PROJECT = "agent-board"
ROOT = Path("/opt") / PROJECT
ETC = Path("/etc") / PROJECT
STATE = Path("/var/lib") / PROJECT
UNITS = Path("/etc/systemd/system")
BIN = Path("/usr/local/bin")
MODULES = ("scripts/poller.mjs", "scripts/wake.mjs", "scripts/retry-after.mjs", "src/rules.mjs", "src/sessions.mjs")
PACKAGES = ("ca-certificates curl git jq tmux python3 tar xz-utils gnupg openssh-client "
            "util-linux coreutils passwd sudo tzdata openssl").split()


def check(missing, probe, *args):
    try:
        status, detail = probe(*args)
    except PermissionError:
        status, detail = "unknown", "can't tell without sudo" if os.geteuid() else "access denied"
    except FileNotFoundError:
        status, detail = "missing", missing
    except (OSError, ValueError, subprocess.SubprocessError):
        status, detail = "unknown", "could not verify locally"
    return status, detail


def metadata(path, directory=False, owner=0, mode=None, executable=False):
    """Do not follow an unexpected link or open a special file."""
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != owner or info.st_mode & 0o7022:
        return False
    if mode is not None and stat.S_IMODE(info.st_mode) != mode:
        return False
    return not executable or info.st_mode & 0o111 == 0o111


def folder(path):
    return all(metadata(p, directory=True) for p in [*reversed(path.parents), path])


def command(*args):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, cwd="/", timeout=5, text=True)


def system():
    os_info = platform.freedesktop_os_release()
    if (os_info.get("ID"), os_info.get("VERSION_ID"), platform.machine()) != ("ubuntu", "24.04", "x86_64"):
        return "unsupported", "only Ubuntu 24.04 x86_64 is supported so far, continuing inspection"
    return "ok", "Ubuntu 24.04 x86_64"


def missing_packages():
    result = command("/usr/bin/dpkg-query", "-W", r"-f=${Package} ${Status}\n")
    if result.returncode:
        raise ValueError("package database")
    installed = set(result.stdout.splitlines())
    return [p for p in PACKAGES if p + " install ok installed" not in installed]


def packages():
    missing = missing_packages()
    if missing:
        return "missing", "Ubuntu packages via apt: " + " ".join(missing)
    return "ok", "base packages installed"


def node():
    # The poller uses env node. Inspect the first installation on its path.
    for prefix in (Path("/usr/local"), Path("/usr")):
        binary = prefix / "bin/node"
        try:
            if not folder(binary.parent) or not metadata(binary, executable=True):
                return "conflict", f"expected a root-owned Node executable at {binary}"
        except FileNotFoundError:
            continue
        header = prefix / "include/node/node_version.h"
        try:
            if not folder(header.parent) or not metadata(header):
                return "conflict", "unexpected Node headers"
            parts = dict(re.findall(r"^#define NODE_(MAJOR|MINOR|PATCH)_VERSION\s+([0-9]+)$",
                                    header.read_text(), re.M))
            version = tuple(int(parts[k]) for k in ("MAJOR", "MINOR", "PATCH"))
            source = "headers"
        except (FileNotFoundError, KeyError):
            if prefix != Path("/usr"):
                return "unknown", f"cannot verify the version of {binary} without headers"
            # Distribution packages may ship the headers separately.
            result = command("/usr/bin/dpkg-query", "-W", "-f=${Status} ${Version}", "nodejs")
            match = re.match(r"install ok installed (?:[0-9]+:)?(\d+)\.(\d+)\.(\d+)\b", result.stdout)
            if result.returncode or not match:
                return "unknown", f"cannot verify the version of {binary} from the package database"
            version = tuple(map(int, match.groups()))
            source = "nodejs package"
        if version < (22, 19, 0):
            return "conflict", f"expected Node 22.19.0 or newer at {binary}"
        return "ok", f"{binary}, {source} version {'.'.join(map(str, version))} (binary not executed)"
    return "missing", "Node.js at /usr/local/bin/node or /usr/bin/node"


def release():
    if not folder(ROOT):
        return "conflict", f"expected a real root-owned directory at {ROOT}"
    for name in MODULES:
        path = ROOT / name
        try:
            if not folder(path.parent) or not metadata(path):
                return "conflict", f"unexpected release file or directory at {path}"
        except FileNotFoundError:
            return "conflict", f"incomplete release, expected {path}"
    marker = ROOT / ".deployed-sha"
    try:
        if not metadata(marker) or not re.fullmatch(rb"[0-9a-f]{40}\n", marker.read_bytes()):
            return "conflict", f"unexpected release marker at {marker}"
    except FileNotFoundError:
        return "ok", f"poller files present at {ROOT}, version unknown (no release marker)"
    return "ok", f"release marker and poller files present at {ROOT}, contents not authenticated"


def local_uid(user, home):
    for row in Path("/etc/passwd").read_text().splitlines():
        fields = row.split(":")
        if fields[0] == user:
            if len(fields) == 7 and int(fields[2]) > 0 and fields[5:] == [str(home), "/usr/sbin/nologin"]:
                return int(fields[2])
            return -1
    return None


def account(user, home):
    if len(user) > 32:
        return "conflict", "zone name too long for a 32-character service account"
    uid = local_uid(user, home)
    if uid == -1:
        return "conflict", "expected a dedicated local account with its zone home and nologin"
    return ("missing" if uid is None else "ok"), f"local user {user} with home {home}"


def directories(user, home):
    if not folder(STATE):
        return "conflict", "unexpected state directory"
    uid = local_uid(user, home)
    if uid is None and not home.is_symlink() and not home.exists():
        return "missing", f"private zone home and CLI folders under {home}"
    if uid is None or uid == -1:
        return "conflict", "check the zone account first"
    for path in (home, home / ".claude-acct1", home / ".codex"):
        if not metadata(path, directory=True, owner=uid, mode=0o700):
            return "conflict", f"expected {path} owned by the zone user with mode 0700"
    return "ok", str(home)


def cli(name, zone):
    """Check the launcher's local installation layout without starting it."""
    if not folder(BIN):
        return "conflict", "unexpected binary directory"
    path = BIN / name
    if name == "codex":
        prefix = Path("/opt/codex-cli")
        link = path.lstat()
        if not stat.S_ISLNK(link.st_mode) or link.st_uid or os.readlink(path) != str(prefix / "current/node_modules/.bin/codex"):
            return "conflict", "unexpected Codex launcher"
        current = prefix / "current"
        if not folder(prefix) or current.lstat().st_uid or not current.is_symlink():
            return "conflict", "unexpected Codex version link"
        version = os.readlink(current)
        if not re.fullmatch(r"versions/\d+\.\d+\.\d+", version):
            return "conflict", "unexpected Codex version"
        modules = prefix / version / "node_modules"
        stub = modules / ".bin/codex"
        if (not folder(stub.parent) or stub.lstat().st_uid or not stub.is_symlink()
                or os.readlink(stub) != "../@openai/codex/bin/codex.js"):
            return "conflict", "unexpected Codex package link"
        target = modules / "@openai/codex/bin/codex.js"
    else:
        if zone == "claude-cli":
            return "conflict", "the zone file name overlaps the public Claude binary selector"
        pin = ETC / "claude-cli.env"
        if not metadata(path, executable=True) or not folder(ETC) or not metadata(pin, mode=0o644):
            return "conflict", "unexpected Claude launcher or public pin file"
        wrapper = Path(__file__).parent.parent / "deploy/claude-cli-update/claude"
        if path.read_bytes() != wrapper.read_bytes():
            return "conflict", "Claude wrapper differs from this checkout"
        # Only the public, world-readable binary selector. Never open a zone file.
        lines = [line for line in pin.read_text().splitlines() if line.strip() and not line.startswith("#")]
        if len(lines) != 1 or not re.fullmatch(
                rf"(?:AGENT_BOARD_CLAUDE_BIN|CLAUDE_BIN)={ROOT}/claude/versions/\d+\.\d+\.\d+/claude", lines[0]):
            return "conflict", "unexpected Claude binary selector"
        target = Path(lines[0].split("=", 1)[1])
    if not folder(target.parent) or not metadata(target, executable=True):
        return "conflict", f"check the {name} executable and its parent directories"
    return "ok", f"launcher and target present at {path}, contents not authenticated"


def settings(zone):
    if not folder(ETC) or not metadata(ETC / (zone + ".env"), mode=0o600):
        return "conflict", "expected a root-owned regular file with mode 0600"
    return "ok", "permissions only, no settings or credentials read"


def service(zone, suffix):
    template = f"{PROJECT}-{suffix}"
    unit = template.replace("@.", f"@{zone}.")
    path = UNITS / template
    if not folder(UNITS) or not metadata(path, mode=0o644):
        return "conflict", "unexpected unit path, owner or permissions"
    if path.read_bytes() != (Path(__file__).parent.parent / "systemd" / template).read_bytes():
        return "conflict", "installed unit differs from this checkout"
    if suffix.endswith("timer") or suffix.startswith("poller"):
        if systemd()[0] != "ok" or not Path("/usr/bin/systemctl").is_file():
            return "unknown", f"unit installed, cannot check {unit} without systemd"
        for action in ("is-enabled", "is-active"):
            result = command("/usr/bin/systemctl", action, unit)
            if result.stdout.strip() in ("disabled", "inactive", "failed", "masked"):
                return "conflict", f"check systemctl {action} {unit}"
            if result.returncode or result.stdout.strip() not in ("enabled", "active"):
                if os.geteuid():
                    return "unknown", f"can't tell without sudo, check systemctl {action} {unit}"
                return "unknown", f"check systemctl {action} {unit}"
    return "ok", unit


def systemd():
    return ("ok", "booted") if Path("/run/systemd/system").is_dir() else (
        "unsupported", "systemd is not running, continuing inspection")


def action(results, name, requires, command_line):
    waiting = [step for step in requires if results[step][0] != "ok"]
    if waiting:
        results[name] = "later", "waiting for " + ", ".join(waiting)
    else:
        results[name] = "manual", command_line


def inventory(zone):
    user, home = f"{PROJECT}-{zone}", STATE / zone
    results = {
        "platform": check("Ubuntu release information in /etc/os-release", system),
        "systemd": check("systemd in /run/systemd/system", systemd),
        "packages": check("Ubuntu package query tool /usr/bin/dpkg-query", packages),
        "node": check("Node.js at /usr/local/bin/node or /usr/bin/node", node),
        "release": check(f"factory code in a real directory at {ROOT}", release),
        "account": check(f"local user {user} in /etc/passwd", account, user, home),
        "directories": check(f"private zone home {home} with .claude-acct1 and .codex", directories, user, home),
    }
    for name in ("claude", "codex"):
        results[name] = check(f"complete {name} installation with launcher at {BIN / name}", cli, name, zone)

    prefix = f'sudo -u {user} env -i HOME={home} TERM="${{TERM:-dumb}}" PATH=/usr/local/bin:/usr/bin:/bin'
    login = ["platform", "packages", "node", "release", "account", "directories"]
    action(results, "claude-login", [*login, "claude"],
           f"after verifying Claude, run {prefix} CLAUDE_CONFIG_DIR={home}/.claude-acct1 claude auth login --claudeai")
    action(results, "codex-login", [*login, "codex"],
           f"after verifying Codex, run {prefix} CODEX_HOME={home}/.codex codex login --device-auth")
    results["codex-expiry"] = "info", "A Codex login expires after 10 days without use. No daily check is installed here."
    results["settings"] = check(f"root-only zone settings at {ETC}/{zone}.env", settings, zone)
    for name, suffix in (("poller", "poller@.service"), ("health", "health@.service"), ("timer", "health@.timer")):
        results[name] = check(f"systemd unit template at {UNITS}/{PROJECT}-{suffix}", service, zone, suffix)
    action(results, "connectivity", ["systemd", "poller", "health", "timer", "settings"],
           f"check the last health result with systemctl show {PROJECT}-health@{zone}.service -p Result -p ExecMainExitTimestamp")

    return results


def report(zone):
    results = inventory(zone)
    for name, (status, detail) in results.items():
        print(status, name, detail)
    count = sum(status == "missing" for status, _ in results.values())
    for priority in ("conflict", "unknown", "missing", "unsupported", "manual"):
        for name, (status, _) in results.items():
            if status == priority:
                heading = "Unit templates" if name in {"account", "directories", "settings", "poller", "health", "timer"} else "board poller"
                print(f"next {name} {count} missing steps. See SETUP.md under '{heading}'.")
                return



# The first installation phase. No zone credentials, accounts or services.
CHECKOUT = Path(__file__).absolute().parent.parent
HEADER = Path("/usr/local/include/node/node_version.h")
NODE = BIN / "node"
APT = "/usr/bin/apt-get"


class Stop(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Stop(message)


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


def release_inputs():
    # Trust comes from the administrator verifying this checkout before sudo.
    # Read each file from the chosen commit, never from an uncommitted edit.
    require(folder(CHECKOUT) and folder(CHECKOUT / ".git"), "use a root-owned Git clone in a protected directory")

    def git(*args):
        r = subprocess.run(["/usr/bin/git", "--no-replace-objects", *args], cwd=CHECKOUT,
                           stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20)
        require(r.returncode == 0, "cannot read the chosen release from Git")
        return r.stdout

    commit = git("rev-parse", "--verify", "HEAD")
    require(re.fullmatch(rb"[0-9a-f]{40}\n", commit), "expected a full release commit")
    files = {}
    for name in (*MODULES, "scripts/setup-server.py", "scripts/setup-server.sh"):
        path = CHECKOUT / name
        blob = git("cat-file", "blob", commit.decode().strip() + ":" + name)
        require(folder(path.parent) and metadata(path) and blob == path.read_bytes(),
                f"check owner and local changes for {name}")
        if name in MODULES:
            files[name] = blob
    files[".deployed-sha"] = commit
    return files


def download(path, maximum):
    from http.client import HTTPSConnection
    client = HTTPSConnection("nodejs.org", timeout=60)
    try:
        client.request("GET", "/dist/" + path)
        response = client.getresponse()
        require(response.status == 200, "Node release download failed")
        data = response.read(maximum + 1)
        require(0 < len(data) <= maximum, "unexpected Node download size")
        return data
    finally:
        client.close()


def node_inputs():
    import hashlib
    import io
    import tarfile
    sums = download("latest-v24.x/SHASUMS256.txt", 1024 * 1024).decode("ascii")
    matches = re.findall(r"^([0-9a-f]{64}) +node-(v24\.\d+\.\d+)-linux-x64\.tar\.xz$", sums, re.M)
    require(len(matches) == 1, "expected one Node 24 Linux x64 checksum")
    digest, version = matches[0]
    stem = f"node-{version}-linux-x64"
    data = download(f"{version}/{stem}.tar.xz", 96 * 1024 * 1024)
    require(hashlib.sha256(data).hexdigest() == digest, f"Node {version} checksum mismatch")
    # Read exactly two regular members by name. No archive paths are extracted.
    wanted = {stem + "/bin/node": NODE, stem + "/include/node/node_version.h": HEADER}
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:xz") as archive:
        for item in archive:
            if item.name not in wanted:
                continue
            dest = wanted[item.name]
            require(item.isfile() and 0 < item.size < 256 * 1024 * 1024 and dest not in files,
                    f"unexpected Node {version} archive member")
            files[dest] = archive.extractfile(item).read()
    require(set(files) == {NODE, HEADER}, f"incomplete Node {version} archive")
    print("verified node", version, "Linux x64 archive checksum")
    return files


def preflight(zone, release_files):
    results = inventory(zone)
    require(results["platform"][0] == "ok", "requires Ubuntu 24.04 x86_64")
    for name, (status, _) in results.items():
        require(status not in {"conflict", "unknown"}, f"inspect {name} before installing")
    if results["release"][0] == "ok":
        for name, contents in release_files.items():
            path = ROOT / name
            if name == ".deployed-sha" and absent(path):
                continue
            require(path.read_bytes() == contents, "installed release differs, see docs/SERVER-CHECK.md under Upgrades")
    if results["node"][0] == "missing":
        require(folder(BIN) and folder(HEADER.parent.parent), "check /usr/local directories")
        require(absent(HEADER.parent) or folder(HEADER.parent), "unexpected Node include directory")
    return [name for name in ("packages", "node", "release") if results[name][0] == "missing"]


def install_packages():
    missing = missing_packages()
    if not missing:
        return
    for args in (["update", "--error-on=any"], ["install", "-o", "DPkg::Lock::Timeout=120",
                                              "-y", "--no-install-recommends", "--no-remove", "--no-upgrade", *missing]):
        r = subprocess.run([APT, *args], cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=600)
        require(r.returncode == 0, f"apt-get {args[0]} failed, wait for other updates and check apt before retrying")
    require(not missing_packages(), "package installation incomplete")


def install_node(files):
    import tempfile
    # Publish the executable last. A retry may reuse an identical version header.
    if absent(HEADER.parent):
        HEADER.parent.mkdir(mode=0o755)
    for path in (HEADER, NODE):
        require(folder(path.parent), "unexpected Node directory")
        if path == HEADER and not absent(path):
            require(metadata(path) and path.read_bytes() == files[path], f"different Node header already present at {HEADER}")
            continue
        with tempfile.NamedTemporaryFile(dir=path.parent) as staged:
            staged.write(files[path])
            staged.flush()
            os.fchmod(staged.fileno(), 0o755 if path == NODE else 0o644)
            os.link(staged.name, path)
    require(node()[0] == "ok", "verify the Node installation")


def install_release(files):
    import ctypes
    import tempfile
    require(folder(ROOT.parent), "check the release parent")
    with tempfile.TemporaryDirectory(dir=ROOT.parent) as work:
        stage = Path(work) / PROJECT
        for name, contents in files.items():
            path = stage / name
            path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
            path.write_bytes(contents)
            path.chmod(0o755 if name == "scripts/poller.mjs" else 0o644)
        # Ubuntu renameat2 with RENAME_NOREPLACE publishes the complete directory
        # in one operation and fails even if an empty directory appeared meanwhile.
        rename = ctypes.CDLL(None).renameat2
        require(rename(-100, bytes(stage), -100, bytes(ROOT), 1) == 0, "could not create the release directory")


def apply(zone):
    import fcntl
    import http.client
    import tarfile
    step = "preflight"
    try:
        require(os.geteuid() == 0, "run --apply as the administrator")
        os.umask(0o022)
        os.environ.clear()
        os.environ.update(PATH="/usr/bin:/bin", LC_ALL="C", HOME="/root", DEBIAN_FRONTEND="noninteractive",
                          GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_TERMINAL_PROMPT="0")
        require(folder(ROOT.parent), "check /opt")
        lock = os.open(ROOT.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("another installation holds the lock on /opt, wait and retry") from None
        files = release_inputs()
        todo = preflight(zone, files)
        if "node" in todo:
            step = "node"
            print("checking node downloading the latest Node 24 archive and checksum", flush=True)
            runtime = node_inputs()
            if not absent(HEADER):
                require(metadata(HEADER) and HEADER.read_bytes() == runtime[HEADER], f"different Node header already present at {HEADER}")
        for step in todo:
            require(step in preflight(zone, files), "state changed, inspect before retrying")
            print("installing", step, flush=True)
            if step == "packages":
                install_packages()
            elif step == "node":
                install_node(runtime)
            else:
                install_release(files)
            print("installed", step, "ready for inspection")
        require(not preflight(zone, files), "installation incomplete")
        if not todo:
            print("ok install nothing to do for packages, Node or the poller release")
    except Stop as exc:
        sys.exit(f"error {step} {exc}")
    except (OSError, ValueError, subprocess.SubprocessError, http.client.HTTPException, tarfile.TarError):
        sys.exit(f"error {step} check local paths, package access and network, then inspect again")


if __name__ == "__main__":
    args = sys.argv[1:]
    if (len(args) not in (2, 3) or args[0] != "--zone" or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", args[1])
            or (len(args) == 3 and args[2] != "--apply")):
        sys.exit("error arguments usage: scripts/setup-server.sh --zone zone-a [--apply]")
    if len(args) == 3:
        apply(args[1])
    report(args[1])
