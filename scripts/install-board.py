"""Plan or apply a board release in the current project. Manage BOARD.md,
.claude/rules/board.md, scripts/board.sh, scripts/after-summary.py,
scripts/handover.sh and .board/manifest.json. Add a pointer in AGENTS.md,
two hooks in .claude/settings.json and necessary .gitignore exceptions.
Create missing BRAIN.md and, if provided, ACCOUNTS.md. No network or Git writes."""
import argparse
import base64
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE.parent / "template"
ENV_URL = "from the environment"
MANIFEST = ".board/manifest.json"
SETTINGS = ".claude/settings.json"
OWNED = ("BOARD.md", ".claude/rules/board.md", "scripts/board.sh",
         "scripts/after-summary.py", "scripts/handover.sh")
KEYS = ("PROJECT_NAME", "PROJECT_ID", "REPO_FULL_NAME", "TRUST_ZONE", "BOARD_URL", "CONNECTOR_NAME")


def git(*args, codes=(0,), cwd=None, stdin=None):
    result = subprocess.run(["git", *args], capture_output=True, cwd=cwd, input=stdin,
                            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
    if result.returncode not in codes:
        raise ValueError(f"git {args[0]} failed. Check the checkout and submodules.")
    return result.stdout


def read(name):
    path = Path(name)
    for parent in reversed(path.parents):
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            raise ValueError(f"{name}: expected a directory at {parent}, without links")
        if parent != Path(".") and os.path.lexists(parent / ".git"):
            raise ValueError(f"{name}: nested repository")
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f"{name}: expected a regular file without links")
    return path.read_bytes()


def lf(data):
    return data.replace(b"\r\n", b"\n")


def checksum(data):
    return base64.b64encode(hashlib.sha256(lf(data)).digest()).decode()


def parse(data, name):
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError("duplicate keys")
        return dict(pairs)

    def invalid(_):
        raise ValueError("invalid number")

    try:
        value = json.loads(data, object_pairs_hook=unique, parse_constant=invalid)
        if not isinstance(value, dict):
            raise ValueError("expected an object")
        return value
    except ValueError as error:
        raise ValueError(f"{name}: invalid JSON ({error})") from None


def coordinates(board, onboard):
    if onboard:
        values = {key: os.environ.get(key, "") for key in KEYS}
    else:
        if board is None:
            raise ValueError("Missing BOARD.md. Use --onboard for an initial installation.")
        values = {}
        for key in KEYS:
            found = re.findall("^" + key + "=(.*)$", lf(board).decode(), re.M)
            if len(found) != 1:
                raise ValueError(f"BOARD.md: expected one {key}")
            values[key] = found[0]
    for key, value in values.items():
        if not value.strip() or not value.isprintable() or "{{" in value or "}}" in value:
            raise ValueError(f"BOARD.md: missing or invalid {key}")
    for key, pattern in (("PROJECT_ID", r"[a-z0-9][a-z0-9_-]{0,99}"),
                         ("TRUST_ZONE", r"[a-z0-9][a-z0-9_-]{0,63}"),
                         ("REPO_FULL_NAME", r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+")):
        if not re.fullmatch(pattern, values[key]):
            raise ValueError(f"BOARD.md: invalid {key}")
    if values["BOARD_URL"] == ENV_URL:
        return values
    url = urlsplit(values["BOARD_URL"])
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or values["BOARD_URL"] != "https://" + url.netloc or " " in url.netloc):
        raise ValueError("BOARD.md: expected an HTTPS board origin")
    return values


def legacy_board(data, values, known):
    # The releases before the manifest substituted these 13 slots. Use offsets
    # into the unfilled template. Even a one-letter project ID may occur in prose.
    slots = (*KEYS, "CONNECTOR_NAME", "CONNECTOR_NAME", "TRUST_ZONE",
             "CONNECTOR_NAME", "CONNECTOR_NAME", "PROJECT_ID", "TRUST_ZONE")
    for digest, positions in known.items():
        candidate = lf(data).decode()
        for i, key in zip(positions, slots, strict=True):
            value = values[key]
            if not candidate.startswith(value, i):
                break
            candidate = candidate[:i] + "{{" + key + "}}" + candidate[i + len(value):]
        else:
            if checksum(candidate.encode()) == digest:
                return True
    return False


def changed(name, old, new):
    # Show changed ranges without copying potentially private project text to logs.
    a, b = (lf(x or b"").split(b"\n") for x in (old, new))
    for tag, i, j, k, m in difflib.SequenceMatcher(None, a, b).get_opcodes():
        if tag != "equal":
            print(f"{name}: {tag}  @@ -{i+1},{j-i} +{k+1},{m-k} @@", file=sys.stderr)
    raise ValueError(f"{name} was changed or is not a known board file. Compare with the release locally.")


def managed(files, onboard, url_from_env):
    values = coordinates(files["BOARD.md"], onboard)
    release = {name: lf((TEMPLATE / name).read_bytes()) for name in OWNED}
    version = checksum(json.dumps({k: checksum(v) for k, v in release.items()}, sort_keys=True).encode())
    template = release["BOARD.md"].decode()
    if set(re.findall(r"{{(\w+)}}", template)) != set(KEYS):
        raise ValueError("Invalid BOARD.md template")

    def render(coords):
        rendered = re.sub(r"{{(\w+)}}", lambda m: coords[m[1]], template)
        if "{{" in rendered:
            raise ValueError("Unfilled BOARD.md placeholder")
        return rendered.encode()

    release["BOARD.md"] = render(values)
    previous = files[MANIFEST]
    legacy = json.loads((HERE / "legacy-templates.json").read_bytes())
    if previous is not None:
        state = parse(previous, MANIFEST)
        hashes = state.get("sha256")
        if (onboard or set(state) != {"version", "sha256"} or not isinstance(hashes, dict)
                or set(hashes) != set(OWNED)
                or any(not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9+/]{43}=", value)
                       for value in [state["version"], *hashes.values()])):
            raise ValueError(f"{MANIFEST}: unexpected installation record")
    for name, new in release.items():
        old = files[name]
        if previous is not None:
            # A coordinate correction changes the recorded digest. Accept it only
            # when the entire file matches this release with those coordinates.
            if name == "BOARD.md" and old is not None and lf(old) == new:
                continue
            if old is None or checksum(old) != hashes[name]:
                changed(name, old, new)
        elif old is not None:
            if name == "BOARD.md" and onboard:
                # A retry after the first push must still be an unfilled template.
                if lf(old) != template.encode() and checksum(old) not in legacy[name]:
                    changed(name, old, new)
            elif lf(old) != new and checksum(old) not in legacy.get(name, {}):
                if name != "BOARD.md" or not legacy_board(old, values, legacy[name]):
                    changed(name, old, new)
    # Check the original coordinates first, including on pre-manifest installations.
    if url_from_env:
        release["BOARD.md"] = render({**values, "BOARD_URL": ENV_URL})
    state = {"version": version, "sha256": {k: checksum(v) for k, v in release.items()}}
    release[MANIFEST] = (json.dumps(state, indent=2) + "\n").encode()
    return release


def add_hooks(old):
    default = (TEMPLATE / SETTINGS).read_bytes()
    if old is None:
        return default
    text = old.decode()
    settings = parse(text, SETTINGS)
    hooks = settings.get("hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError(f"{SETTINGS}: hooks must be an object")
    missing = {}
    for event, (entry,) in parse(default, SETTINGS)["hooks"].items():
        groups = hooks.get(event, [])
        if not isinstance(groups, list):
            raise ValueError(f"{SETTINGS}: expected an array for {event}")
        found = False
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
                raise ValueError(f"{SETTINGS}: invalid hook group for {event}")
            for action in group["hooks"]:
                if not isinstance(action, dict):
                    raise ValueError(f"{SETTINGS}: invalid action for {event}")
                if "after-summary.py" in str(action.get("command", "")):
                    if (found or group.get("matcher") != entry.get("matcher")
                            or action != entry["hooks"][0]):
                        raise ValueError(f"{SETTINGS}: review conflicting {event} hook")
                    found = True
        if not found:
            missing[event] = [entry]
    # Insert just the new entries. Re-serializing arbitrary project settings
    # would reformat the entire file and could round numbers.
    if not missing:
        return old
    if "hooks" not in settings:
        return insert(text, (), "hooks", missing).encode()
    for event, entries in missing.items():
        if event in hooks:
            text = insert(text, ("hooks", event), None, entries[0])
        else:
            text = insert(text, ("hooks",), event, entries)
    return text.encode()


def insert(text, path, key, value):
    """Find the closing bracket of a validated JSON container by key path."""
    decoder = json.JSONDecoder()
    spaces = re.compile(r"\s*")

    def skip(i):
        return spaces.match(text, i).end()

    start = skip(0)
    for name in path:
        i = skip(start + 1)
        while True:
            field, i = decoder.raw_decode(text, i)
            i = skip(skip(i) + 1)  # colon
            if field == name:
                start = i
                break
            _, i = decoder.raw_decode(text, i)
            i = skip(skip(i) + 1)  # comma
    container, end = decoder.raw_decode(text, start)
    # Match the file's first indentation step and line endings. Keep all
    # existing bytes, including whitespace before the closing bracket.
    newline = "\r\n" if "\r\n" in text else "\n"
    indent = re.search(r"\n([ \t]+)\S", text)
    step = indent[1] if indent else "  "
    base = re.match(r"[ \t]*", text[text.rfind("\n", 0, start) + 1:])[0]
    prefix = newline + base + step
    addition = (json.dumps(key) + ": " if key else "") + json.dumps(value, indent=step)
    at = len(text[:end - 1].rstrip())
    closing = "" if "\n" in text[at:end] else newline + base
    return text[:at] + ("," if container else "") + prefix + addition.replace("\n", prefix) + closing + text[at:]


def append(old, lines):
    newline = b"\r\n" if b"\r\n" in old else b"\n"
    return old + (b"" if not old or old.endswith(b"\n") else newline) + newline.join(
        line.encode() for line in lines) + newline


def ignored(paths):
    return set(git("check-ignore", "--", *paths, codes=(0, 1)).decode().splitlines())


def exceptions(paths):
    hidden = ignored(paths)
    if not hidden:
        return []
    if SETTINGS in hidden:
        print(f"Before pulling this change, everyone should save a copy of their own {SETTINGS}. "
              "Git may overwrite ignored settings.", file=sys.stderr)
    # A personal excludes file or .git/info/exclude must never determine
    # which paths are hidden in everyone else's checkout.
    sources = git("check-ignore", "-v", "-z", "--stdin",
                  stdin=b"".join(os.fsencode(name) + b"\0" for name in sorted(hidden)))
    fields = sources.split(b"\0")[:-1]
    # Each NUL-separated record contains source, line number, pattern and path.
    if len(fields) != 4 * len(hidden):
        raise ValueError("Git ignore rules changed during planning")
    for i in range(0, len(fields), 4):
        source, _, _, name = fields[i:i + 4]
        path = Path(os.fsdecode(name))
        if Path(os.fsdecode(source)) not in {parent / ".gitignore" for parent in path.parents}:
            raise ValueError(f"{path} is ignored by {os.fsdecode(source)!r}. Review that local rule first.")
    parents = {p for name in hidden for p in Path(name).parents if p != Path(".")}
    # Git treats "dir/" as a match for "dir/*", and cannot tell that a
    # missing "dir" is a directory. Ask with real directories in a scratch
    # tree carrying only the applicable ignore files and Git configuration.
    with tempfile.TemporaryDirectory() as tmp:
        for folder in parents | {Path(".")}:
            (Path(tmp) / folder).mkdir(parents=True, exist_ok=True)
            path = folder / ".gitignore"
            data = read(path)
            if data is not None:
                (Path(tmp) / path).write_bytes(data)
        repo = git("rev-parse", "--absolute-git-dir").decode().rstrip("\n")

        def excluded(names):
            if not names:
                return set()
            result = git("--git-dir=" + repo, "--work-tree=" + tmp, "check-ignore",
                         "--no-index", "--", *map(str, names), cwd=tmp, codes=(0, 1))
            return set(result.decode().splitlines())

        blocked = excluded(parents)
        rules = {}
        for name in sorted(hidden):
            if Path(name).exists():
                raise ValueError(f"{name}: refusing to expose an ignored local file")
            for parent in reversed(Path(name).parents):
                if str(parent) in blocked:
                    if (parent / ".gitignore").exists():
                        raise ValueError(f"Review nested ignore rules under {parent} first")
                    rules[f"!/{parent}/"] = None
                    rules[f"/{parent}/*"] = None
            rules["!/" + name] = None
        (Path(tmp) / ".gitignore").write_bytes(append(read(".gitignore") or b"", rules))
        remaining = excluded(hidden)
        if remaining:
            raise ValueError("Ignored by Git: " + ", ".join(sorted(remaining)))
        return list(rules)


def apply(files, changes):
    # Prepare every replacement first. Keep originals on this filesystem until
    # every rename and the final Git visibility check have succeeded.
    made, installed = [], []
    with tempfile.TemporaryDirectory(dir=".") as tmp:
        staged = Path(tmp)
        for name, data in changes.items():
            out = staged / name
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(data)
            mode = Path(name).stat().st_mode if files[name] is not None else out.stat().st_mode
            if name in OWNED and name.endswith(".sh"):
                mode |= (mode & 0o444) >> 2
            out.chmod(mode & 0o777)
        for name, original in files.items():
            if read(name) != original:
                raise ValueError(f"{name} changed during planning")
        try:
            for name in changes:
                path = Path(name)
                for parent in reversed(path.parents):
                    if not parent.exists():
                        parent.mkdir()
                        made.append(parent)
                backup = None
                if files[name] is not None:
                    backup = staged / f"old-{len(installed)}"
                    os.link(path, backup)
                installed.append((path, backup))
                os.replace(staged / name, path)
            hidden = ignored(changes)
            if hidden:
                raise ValueError("Ignored by Git: " + ", ".join(sorted(hidden)))
        except BaseException:
            for path, backup in reversed(installed):
                if backup:
                    os.replace(backup, path)
                else:
                    path.unlink(missing_ok=True)
            for parent in reversed(made):
                parent.rmdir()
            raise


def with_pointer(agents):
    starter = (TEMPLATE / "AGENTS.md").read_bytes()
    if agents is None:
        return starter
    if b"\0" in agents:
        raise ValueError("AGENTS.md contains a NUL byte. Check its encoding before installing.")
    pointer = starter.rstrip(b"\r\n")
    bom = b"\xef\xbb\xbf" if agents.startswith(b"\xef\xbb\xbf") else b""
    original = agents[len(bom):]
    lines = original.splitlines(keepends=True)
    at = 0
    if lines and lines[0].strip() in (b"---", b"+++"):
        fence = lines[0].strip()
        for n, line in enumerate(lines[1:], 1):
            if line.rstrip() == fence or (fence == b"---" and line.rstrip() == b"..."):
                at = n + 1
                break
        else:
            raise ValueError("Check unclosed AGENTS.md front matter")
    elif lines and re.match(rb"^#{1,6}[ \t]", lines[0]):
        at = 1
    elif len(lines) > 1 and re.fullmatch(rb"(?:=+|-+)", lines[1].strip()):
        at = 2
    start = bom + b"".join(lines[:at])
    limit = 32 * 1024
    offset = len(start)
    for line in lines[at:]:
        if line.rstrip() == pointer:
            if offset + len(pointer) <= limit:
                return agents
            raise ValueError("Move the board pointer into the first 32 KiB of AGENTS.md")
        offset += len(line)
    newline = b"\r\n" if b"\r\n" in original else b"\n"
    if at:
        if not start.endswith(b"\n"):
            start += newline
        start += newline
    if len(start) + len(pointer) > limit:
        raise ValueError("AGENTS.md header is too long for the board pointer")
    return start + pointer + newline + b"".join(lines[at:])


def account_starter():
    config = os.environ.get("BOARD_PRIVATE_CONFIG")
    if config and not Path(config).is_file():
        raise ValueError("Check BOARD_PRIVATE_CONFIG")
    folder = Path(config).absolute().parent if config else HERE.parent / "private"
    source = folder / "template" / "ACCOUNTS.md"
    if source.is_symlink():
        raise ValueError("Linked account starter")
    return source.read_bytes() if source.exists() else None


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--apply", action="store_true", help="write a complete plan in a clean checkout")
    cli.add_argument("--onboard", action="store_true", help="get the six coordinates from the environment")
    cli.add_argument("--board-url-from-env", action="store_true",
                     help="store a marker instead of the board address (use for every public repository)")
    cli.add_argument("--paths", action="store_true", help="print only changed paths on stdout for the launcher")
    args = cli.parse_args()
    if not os.path.lexists(".git") or git("rev-parse", "--show-prefix").strip():
        raise ValueError("Run from the project checkout root")
    names = [*OWNED, MANIFEST, "AGENTS.md", SETTINGS, ".gitignore"]
    # Existing project records, including links, are never installation targets.
    names.extend(name for name in ("BRAIN.md", "ACCOUNTS.md") if not os.path.lexists(name))
    # Git may call a sparse or assume-unchanged working tree clean while
    # hiding a tracked target. Do not recreate or overwrite one of those.
    for item in git("ls-files", "-v", "--", *names).splitlines():
        if item[:1] != b"H":
            raise ValueError("A target is outside the checkout or hidden from Git status")
    files = {name: read(name) for name in names}
    desired = managed(files, args.onboard, args.board_url_from_env)
    # Only the new repository's first template commit supplies CLAUDE.md.
    # Adding one to an existing repository can shadow its AGENTS.md.
    for name in ("CLAUDE.md", "AGENTS.md"):
        path = Path(name)
        if path.is_symlink() or not path.is_file():
            continue
        data = path.read_bytes()
        for marker in (b"Follow [BOARD.md]", b"After your chat was compacted", b"Extra Claude sessions",
                       b"Handover for claude1 and claude2", b"## Extra sessions"):
            if marker in data:
                print(f"Review old instructions in {name} near '{marker.decode()}' by hand.", file=sys.stderr)
    desired["AGENTS.md"] = with_pointer(files["AGENTS.md"])
    desired[SETTINGS] = add_hooks(files[SETTINGS])
    if "BRAIN.md" in files:
        if Path(".project/PROJECT-BRAIN.md").is_file():
            desired["BRAIN.md"] = (b"# BRAIN.md\n\nThis repository keeps its project brain in "
                                   b"[`.project/PROJECT-BRAIN.md`](.project/PROJECT-BRAIN.md).\n")
        else:
            desired["BRAIN.md"] = (TEMPLATE / "BRAIN.md").read_bytes()
    if "ACCOUNTS.md" in files:
        accounts = account_starter()
        if accounts is not None:
            desired["ACCOUNTS.md"] = accounts
    rules = exceptions(desired)
    if rules:
        desired[".gitignore"] = append(files[".gitignore"] or b"", rules)
    changes = {}
    for name, data in desired.items():
        old = files[name]
        if old is not None:
            executable = name in OWNED and name.endswith(".sh")
            if lf(old) == lf(data) and (not executable or Path(name).stat().st_mode & 0o100):
                continue
            if b"\r\n" in old and name in (*OWNED, MANIFEST):
                data = lf(data).replace(b"\n", b"\r\n")
        changes[name] = data
    if not args.paths:
        for name in changes:
            print("create" if files[name] is None else "update", name)
        if not changes:
            print("Up to date.")
    if args.apply:
        if git("status", "--porcelain", "--untracked-files=normal"):
            raise ValueError("Use a clean checkout before applying")
        if changes:
            apply(files, changes)
    if args.paths:
        for name in changes:
            print(name)
    print("Review your project rules for old board instructions. Keep local decisions. "
          "Check the coordinates and hooks, then reload agents together after merge.", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RecursionError) as exc:
        sys.exit(f"Board installation stopped: {exc}")
