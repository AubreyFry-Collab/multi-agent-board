"""Plan or apply the board files of this release in the current project: for a new one, for one that joins, for an update,
and for one that still has our files at the old places. Everything of ours goes into .board/, and the project's values into
agent-board.json. Outside of it, there are two small files for Claude and Cursor, a line in AGENTS.md, two hooks in
.claude/settings.json and what .gitignore needs. Creates a missing BRAIN.md. An empty repository gets a few more.
No network or Git writes."""
import argparse
import base64
import contextlib
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unicodedata
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
FACTORY = HERE.parent
TEMPLATE = FACTORY / "template"  # First drafts, and the pieces that go into files of the project's own.
# Our files in .board/. The originals are in the factory's own .board/, and only these are ever copied from there.
FILES = (".board/BOARD.md", ".board/claude-rules.md", ".board/REST.md", ".board/board.sh",
         ".board/after-summary.py", ".board/handover.sh", ".board/LICENSE")
ENV_URL = "from the environment"
MANIFEST = ".board/manifest.json"
SETTINGS = ".claude/settings.json"
# How full Claude's chat gets before it writes a summary, in tokens. Claude's own name for it, and the factory's.
WINDOW, WINDOW_SETTING = "autoCompactWindow", "claude_auto_compact_window"
# Our hook commands from earlier releases. An update replaces exactly these with the current one.
OLD_HOOKS = ('python3 -I -B "$CLAUDE_PROJECT_DIR/scripts/after-summary.py"',
             'python3 -I -B "$CLAUDE_PROJECT_DIR/scripts/after-summary.py" || exit 0')
# Every line that an earlier release has put into AGENTS.md. A move or an update replaces exactly these. The one of today is
# in template/AGENTS.md. It says why it's there, because without that, most agents remove it when somebody asks them to tidy
# up the file. Whoever changes it tries that again with real agents first.
OLD_POINTERS = (
    b"Before starting work and after a summary, read and follow [.board/BOARD.md](.board/BOARD.md) for the shared project and board instructions.",
    b"Before starting work and after a summary, read and follow [BOARD.md](BOARD.md) for the shared project and board instructions.",
    b"Read and follow [BOARD.md](BOARD.md) for the shared project and board instructions.",
)
# The layout before .board/. A project that still has it moves with the next update.
OWNED = ("BOARD.md", ".claude/rules/board.md", "scripts/board.sh",
         "scripts/after-summary.py", "scripts/handover.sh", ".board/REST.md")
# Projects installed before a file came along have a record without it.
ADDED = {".board/REST.md"}
# The two small files of ours outside of .board/. Claude and Cursor load them by themselves, and the line in each leads to
# the rules. So these two find them even if somebody removes our line from AGENTS.md.
OUTSIDE = {
    ".claude/rules/board.md": b"@../../.board/claude-rules.md\n",
    ".cursor/rules/board.mdc": b"""---
description: Where the shared project and board instructions are
alwaysApply: true
---

Before starting work and after a summary, read and follow `.board/BOARD.md` for the shared project and board instructions.
""",
}
# In a project that has moved, these stay at the old places for a while, because running sessions, hooks and people still
# call them. The first lines say what they are.
STARTERS = {
    "BOARD.md": """# This is only a signpost

The shared rules for the board are in [.board/BOARD.md](.board/BOARD.md), and this project's values are in
[agent-board.json](agent-board.json). Read those two instead. This file can go once nothing names it anymore.
""",
    "scripts/board.sh": """#!/usr/bin/env bash
# Board helper, only a starter: the real file is .board/board.sh. This one can go once nothing calls it anymore.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/../.board/board.sh" "$@"
""",
    "scripts/handover.sh": """#!/usr/bin/env bash
# Only a starter: the real file is .board/handover.sh. This one can go once nothing calls it anymore.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/../.board/handover.sh" "$@"
""",
    "scripts/after-summary.py": '''"""Only a starter, for sessions that still have the old hook: the real file is .board/after-summary.py.
This one can go once no session from before the move is running anymore. It never blocks a prompt."""
import os
import runpy

try:
    runpy.run_path(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".board", "after-summary.py"),
                   run_name="__main__")
except Exception:
    pass
''',
}
# Checksums of every earlier text of the small files above, by name. None so far. Whoever changes one of them adds the old
# one here, or a factory keeps it forever: without a record, only this shows that the file is still as we gave it out.
OLD_TEXTS = {}
VALUES = "agent-board.json"
KEYS = ("PROJECT_NAME", "PROJECT_ID", "REPO_FULL_NAME", "TRUST_ZONE", "BOARD_URL", "CONNECTOR_NAME")
# If a run with --apply stops, its message ends with what that means for the project.
NOW = {"state": ""}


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


def usable(key, value):
    # As in project-values.mjs. The two names can be in any language and have emoji.
    pattern = (r"[^\x00-\x1f\x7f-\x9f\ud800-\udfff\u2028\u2029\u202a-\u202e\u2066-\u2069]+"
               if key in ("PROJECT_NAME", "CONNECTOR_NAME") else r"[ -~]+")
    return re.search(r"[^\s\ufeff]", value) and re.fullmatch(pattern, value) and "{{" not in value and "}}" not in value


def coordinates(board):
    """The six values from a BOARD.md of the old layout."""
    if board is None:
        raise ValueError("BOARD.md is missing, but the record of the board files is there. Take BOARD.md back from Git")
    values = {}
    for key in KEYS:
        found = re.findall("^" + key + "=(.*)$", lf(board).decode(), re.M)
        if len(found) != 1:
            raise ValueError(f"BOARD.md: expected one {key}")
        values[key] = found[0]
    return checked(values, "BOARD.md")


def checked(values, place):
    for key, value in values.items():
        if not usable(key, value):
            raise ValueError(f"{place}: missing or invalid {key}")
    for key, pattern in (("PROJECT_ID", r"[a-z0-9][a-z0-9_-]{0,99}"),
                         ("TRUST_ZONE", r"[a-z0-9][a-z0-9_-]{0,63}"),
                         ("REPO_FULL_NAME", r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+")):
        if not re.fullmatch(pattern, values[key]):
            raise ValueError(f"{place}: invalid {key}")
    if values["BOARD_URL"] == ENV_URL:
        return values
    url = urlsplit(values["BOARD_URL"])
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or values["BOARD_URL"] != "https://" + url.netloc or " " in url.netloc):
        raise ValueError(f"{place}: expected an HTTPS board origin in BOARD_URL, with nothing after it, also no slash")
    return values


def legacy_board(data, values, known):
    # Every BOARD.md with values in it had these 13 slots. Use offsets into the
    # unfilled template. Even a one-letter project ID may occur in prose.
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
    a, b = (lf(x).split(b"\n") for x in (old, new))
    for tag, i, j, k, m in difflib.SequenceMatcher(None, a, b).get_opcodes():
        if tag != "equal":
            print(f"{name}: {tag}  @@ -{i+1},{j-i} +{k+1},{m-k} @@", file=sys.stderr)
    raise ValueError(f"{name} was changed or is not a known board file. Compare with the release locally. "
                     "Move the project's own lines to AGENTS.md, and put our file back as it was, for example from Git")


def old_values(files):
    """The six values of a project with our files at the old places. Stops if one of these isn't as we gave it out,
    because it could have rules of the project's own."""
    values = coordinates(files["BOARD.md"])
    known = json.loads((HERE / "legacy-templates.json").read_bytes())
    hashes = None
    if files[MANIFEST] is not None:
        state = parse(files[MANIFEST], MANIFEST)
        hashes = state.get("sha256")
        if (set(state) != {"version", "sha256"} or not isinstance(hashes, dict)
                or not set(OWNED) - ADDED <= set(hashes) <= set(OWNED)
                or any(not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9+/]{43}=", value)
                       for value in [state["version"], *hashes.values()])):
            raise ValueError(f"{MANIFEST}: unexpected installation record")
    ours, unknown = [], []
    for name in OWNED:
        if in_factory() and name in FILES:
            continue  # Here, it's the original of today.
        old = files[name]
        if old is None:
            if hashes is None or name not in hashes:
                continue
            raise ValueError(f"{name} is missing, but it's in the record of the board files. Take it back from Git")
        # Somebody can have corrected a value by hand, for example after renaming the repository.
        if (checksum(old) in (known.get(name, {}) if hashes is None else {hashes.get(name)})
                or name == "BOARD.md" and legacy_board(old, values, known[name])):
            ours.append(name)
        elif hashes is None:
            unknown.append(name)
        elif name not in hashes:
            raise ValueError(f"{name} is there already, and it isn't ours. Move or rename it first")
        else:
            raise ValueError(f"{name} was changed. Move the project's own lines to AGENTS.md, and put our file back as it was, "
                             "for example from Git")
    if unknown:
        raise ValueError(f"{', '.join(unknown)}: changed, or not from us. This project has no record of our files, so nothing "
                         "here can tell which lines are its own. What's ours: move the project's lines in it to AGENTS.md and "
                         "delete it. What's the project's own can stay. "
                         + (f"Also delete these, they're all ours: {', '.join(ours)}. " if ours else "")
                         + "Then commit that, and run this with --onboard and its six values in the environment")
    return values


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
    wanted = parse(default, SETTINGS)["hooks"]
    known = (*OLD_HOOKS, *(entry["hooks"][0]["command"] for (entry,) in wanted.values()))
    for event, groups in hooks.items():
        if event not in wanted and any(command in known for command in commands(groups)):
            raise ValueError(f"{SETTINGS}: review misplaced {event} hook for after-summary.py")
    for event, (entry,) in wanted.items():
        groups = hooks.get(event, [])
        if not isinstance(groups, list):
            raise ValueError(f"{SETTINGS}: expected an array for {event}")
        found = False
        for g, group in enumerate(groups):
            if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
                raise ValueError(f"{SETTINGS}: invalid hook group for {event}")
            for a, action in enumerate(group["hooks"]):
                if not isinstance(action, dict):
                    raise ValueError(f"{SETTINGS}: invalid action for {event}")
                if "after-summary.py" in str(action.get("command", "")):
                    ours = entry["hooks"][0]
                    if action["command"] in OLD_HOOKS:
                        start, end = locate(text, ("hooks", event, g, "hooks", a, "command"))
                        text = text[:start] + json.dumps(ours["command"]) + text[end:]
                        action["command"] = ours["command"]
                    if (found or group.get("matcher") != entry.get("matcher")
                            or action != ours):
                        raise ValueError(f"{SETTINGS}: review conflicting {event} hook")
                    found = True
        if not found:
            missing[event] = [entry]
    # Insert just the new entries. Re-serializing arbitrary project settings
    # would reformat the entire file and could round numbers.
    if not missing:
        return text.encode()
    if "hooks" not in settings:
        return insert(text, (), "hooks", missing).encode()
    for event, entries in missing.items():
        if event in hooks:
            text = insert(text, ("hooks", event), None, entries[0])
        else:
            text = insert(text, ("hooks",), event, entries)
    return text.encode()


def names_window(settings):
    models = settings.get("modelSettings")
    return WINDOW in settings or any(isinstance(model, dict) and WINDOW in model
                                     for model in (models.values() if isinstance(models, dict) else ()))


def commands(groups):
    # Other events belong to the project, so an unusual entry there is no reason to stop.
    for group in groups if isinstance(groups, list) else ():
        actions = group.get("hooks") if isinstance(group, dict) else None
        for action in actions if isinstance(actions, list) else ():
            if isinstance(action, dict):
                yield action.get("command")


def locate(text, path):
    """Find where a value in validated JSON starts and ends, by its path of keys and indexes."""
    decoder = json.JSONDecoder()
    spaces = re.compile(r"\s*")

    def skip(i):
        return spaces.match(text, i).end()

    start = skip(0)
    for name in path:
        i = skip(start + 1)
        field = -1
        while True:
            if isinstance(name, int):
                field += 1
            else:
                field, i = decoder.raw_decode(text, i)
                i = skip(skip(i) + 1)  # colon
            if field == name:
                start = i
                break
            _, i = decoder.raw_decode(text, i)
            i = skip(skip(i) + 1)  # comma
    return start, decoder.raw_decode(text, start)[1]


def insert(text, path, key, value):
    """Add a value before the closing bracket of a validated JSON container."""
    start, end = locate(text, path)
    container = json.loads(text[start:end])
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
    text = set(outside_code(lines))
    for i, line in enumerate(lines[at:], at):
        if i in text and line.rstrip() == pointer:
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


def outside_code(lines):
    """The numbers of the lines that aren't in a code block. A copy of our line in there is an example of the project's."""
    fence = None
    for i, line in enumerate(lines):
        mark = re.match(rb" {0,3}(`{3,}|~{3,})", line)
        if mark and fence is None:
            fence = mark[1]
        elif mark and mark[1].startswith(fence) and line.strip() == mark[1]:
            fence = None
        elif fence is None:
            yield i


def with_new_line(agents):
    """Put our new line in the place of the old one. If it's there already, for example after a merge, the old one only
    goes."""
    bom = b"\xef\xbb\xbf" if agents.startswith(b"\xef\xbb\xbf") else b""
    lines = agents[len(bom):].split(b"\n")
    new = (TEMPLATE / "AGENTS.md").read_bytes().rstrip(b"\r\n")
    there, at = False, []
    for i in outside_code(lines):
        there |= lines[i].rstrip() == new
        if lines[i].rstrip() in OLD_POINTERS:
            at.append(i)
    if at and not there:
        first = at.pop(0)
        lines[first] = new + (b"\r" if lines[first].endswith(b"\r") else b"")
    if at:
        print("AGENTS.md has our line more than once. Only one stays.", file=sys.stderr)
    return bom + b"\n".join(line for i, line in enumerate(lines) if i not in at)


def values_from_json(data):
    # The same rules as in project-values.mjs, which the launcher uses.
    if data is None:
        raise ValueError(f"{VALUES} is missing. This project has moved to .board/, so it needs that file. Take it from Git")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError(f"{VALUES} isn't saved as UTF-8") from None

    def invalid(_):
        raise ValueError

    try:
        values = json.loads(text, parse_constant=invalid)
    except ValueError:
        values = None
    if not isinstance(values, dict):
        raise ValueError(f"{VALUES}: invalid JSON")
    for key in KEYS:
        same = [name for name in re.findall(r'("(?:[^"\\]|\\.)*")\s*:', text)
                if re.sub("[^A-Z]", "", unicodedata.normalize("NFKC", json.loads(name)).upper()) == key.replace("_", "")]
        if key not in values or same != [f'"{key}"']:
            raise ValueError(f"{VALUES}: {key} has to be there exactly once, written just like that")
        if not isinstance(values[key], str) or not usable(key, values[key]):
            raise ValueError(f"{VALUES}: invalid {key}")
    # As strict as for the old file, because from now on, people edit this one by hand.
    return checked({key: values[key] for key in KEYS}, VALUES)


def mode_of(name):
    return os.lstat(name).st_mode if os.path.lexists(name) else 0


def in_factory():
    """Whether this runs in a checkout of a factory. There, .board/ has the originals: nothing gets written into it, and
    there's no record. Everything else is as in any other project, because a factory can have a board of its own, too.
    Its files show it and not its place, because swarm-start.sh works in a fresh clone. One from before .board/ still has
    the rules in template/, and it's a project like any other."""
    if not all(map(os.path.isfile, ("scripts/install-board.py", "scripts/swarm-start.sh", "template/AGENTS.md"))) \
            or os.path.lexists("template/BOARD.md"):
        return False
    drafts = ("README.md", "BRAIN.md", ".gitignore", SETTINGS)
    missing = [name for name in (*FILES, "scripts/legacy-templates.json", *("template/" + name for name in drafts))
               if not os.path.isfile(name)]
    if missing:
        raise ValueError(f"This looks like a checkout of a factory, but {', '.join(missing)} is missing. Take it back from Git first")
    return True


def which_layout(onboard):
    """"old", "new", or None for a project without our files. Half of one and half of the other stops everything."""
    record = read(MANIFEST)
    if in_factory() and os.path.lexists(VALUES):
        record = None  # One from before the move has nothing to say anymore.
    moved = record is not None and parse(record, MANIFEST).get("layout") == 2
    # Without a record of the old layout, a BOARD.md that's a link or a folder is the project's own.
    board = read("BOARD.md") if stat.S_ISREG(mode_of("BOARD.md")) or (record is not None and not moved) else None
    # The six values show that a BOARD.md is ours.
    valued = all(re.search(rb"^" + key.encode() + rb"=", board or b"", re.M) for key in KEYS)
    if moved and valued:
        raise ValueError(f"BOARD.md has the project's values again, next to {VALUES}. Probably an old branch has brought it "
                         "back. Delete BOARD.md, and also scripts/board.sh, scripts/handover.sh and "
                         "scripts/after-summary.py if they're the old ones from the board files")
    if moved:
        return "new"
    old = record is not None or valued
    there = [name for name in (VALUES, ".board/BOARD.md") if os.path.lexists(name) and not (in_factory() and name in FILES)]
    if old and there:
        different = ""
        with contextlib.suppress(ValueError):
            new, before = values_from_json(read(VALUES)), coordinates(board)
            if keys := [key for key in KEYS if new[key] != before[key]]:
                different = f". {VALUES} and BOARD.md have a different {', '.join(keys)}"
        raise ValueError(f"{there[0]} is there already, but the other board files have the old layout. Either it isn't ours, "
                         "then move or rename it first. Or a move was taken back only halfway" + different)
    if there and not old:
        try:
            values_from_json(read(VALUES))
        except ValueError:
            # One that has none of our names is a file of the project's own that happens to have this name.
            ours = ".board/BOARD.md" in there or any(key.encode() in (read(VALUES) or b"") for key in KEYS)
            if onboard or not ours:
                raise ValueError(f"{there[0]} is there already, and it isn't ours. Move or rename it first") from None
        return "new"  # The record is gone, for example with the whole folder. An unusable file of values stops later.
    return "old" if old else None


def is_text(name, text):
    try:
        old = read(name) or b""
    except ValueError:
        return False
    return lf(old) == text or checksum(old) in OLD_TEXTS.get(name, ())


def was_ours(name, ours):
    """Whether the last commit has this file as we gave it out. Then deleting it takes nothing from the project."""
    def committed(path):
        return git("show", f"HEAD:{path}", codes=(0, 128))

    if name == MANIFEST:
        return True
    record = committed(MANIFEST)
    known = parse(record, MANIFEST).get("sha256") if record and not in_factory() else {}
    return name in ours and checksum(committed(name)) in (
        known.get(name) if isinstance(known, dict) else None, checksum(ours[name]), *OLD_TEXTS.get(name, ()))


def install(args, layout_now):
    """Plan and apply: for a new project, for one that joins, for one that has our files at the old places, and for the
    updates after that."""
    texts = {name: lf((FACTORY / name).read_bytes()) for name in FILES}
    starters = {name: text.encode() for name, text in STARTERS.items()}
    moved, old_layout, factory = layout_now == "new", layout_now == "old", in_factory()
    ours = OUTSIDE if factory else {**texts, **OUTSIDE}
    if old_layout and b"{{PROJECT_NAME}}" in (read("BOARD.md") or b""):
        raise ValueError("BOARD.md has no values yet. An older version of the board files has begun this project and never "
                         "finished it. Delete " + ", ".join(name for name in OWNED if read(name) is not None) + ", and also "
                         "CLAUDE.md and LICENSE if they have nothing of your own. Commit and push that, and run the same "
                         "command again")
    if old_layout and args.onboard:
        raise ValueError("This project has the board files already. Leave out --onboard")
    # At the old places, only what a move has made is ours, and the record says so. Without a record, the text does. In any
    # other project, files and folders with these names are its own, and nobody looks at them.
    hashes, once = {}, []
    if moved:
        record = None if factory else read(MANIFEST)
        if record is not None:
            state = parse(record, MANIFEST)
            hashes, once = state.get("sha256"), state.get("once", [])
            if ({*state} - {"once"} != {"layout", "version", "sha256"} or state["layout"] != 2
                    or not isinstance(hashes, dict) or not isinstance(once, list)):
                raise ValueError(f"{MANIFEST}: unexpected installation record")
        starters = {name: text for name, text in starters.items() if os.path.lexists(name) and (
            name in hashes or (record is None and is_text(name, text)))}
    elif not old_layout:
        starters = {}
    names = [*FILES, *OUTSIDE, MANIFEST, VALUES, *starters, "AGENTS.md", SETTINGS, ".gitignore"]
    # An empty repository gets a few first drafts more, also one of .gitignore. Everywhere else, that's not our job. Any file
    # counts, also one in .claude/ or .board/: somebody has begun to work here.
    empty = not git("ls-files")
    # ACCOUNTS.md says how agents commit and sign in. Where they're working already, that could contradict what works there.
    drafts = ("BRAIN.md", "ACCOUNTS.md", "README.md") if empty else ("BRAIN.md",)
    names.extend(name for name in drafts if not os.path.lexists(name))
    for item in git("ls-files", "-v", "--", *names).splitlines():
        if item[:1] != b"H":
            raise ValueError("A target is outside the checkout or hidden from Git status")
    files = {name: read(name) for name in names}

    if moved:
        values = values_from_json(files[VALUES])
        if args.onboard or (args.board_url_from_env and values["BOARD_URL"] != ENV_URL):
            raise ValueError(f"This project has moved to .board/ already. Its values are in {VALUES}, so change them there")
        for name, new in {**ours, **starters}.items():
            old = files[name]
            # A missing file of ours comes back. A changed one stops everything, because it could have the project's rules.
            if old is not None and lf(old) != new and checksum(old) not in (hashes.get(name), *OLD_TEXTS.get(name, ())):
                changed(name, old, new)
        desired = {**ours, **starters}
    else:
        # What we would write must not be there yet, also not as an ignored file. What was there before the move gets
        # checked by old_values().
        new = {*ours, VALUES, MANIFEST} - ({*OWNED, MANIFEST} if old_layout else set()) - ({MANIFEST} if factory else set())
        for name in sorted(new):
            if files[name] is not None:
                raise ValueError(f"{name} is there already, and it isn't ours. Move or rename it first"
                                 + (". If it's from an older version of the board files, delete it" if name in OWNED else ""))
        if old_layout:
            values = old_values({name: files[name] for name in (*OWNED, MANIFEST)})
        else:
            if not args.onboard:
                raise ValueError("This project has no board files yet. Use --onboard with its six values in the environment")
            values = checked({key: os.environ.get(key, "") for key in KEYS}, "The environment")
        if args.board_url_from_env:
            values["BOARD_URL"] = ENV_URL
        desired = {**ours, VALUES: (json.dumps(values, indent=2, ensure_ascii=False) + "\n").encode()}
        if old_layout:
            desired.update({name: text for name, text in starters.items() if files[name] is not None})

    desired[SETTINGS] = add_hooks(files[SETTINGS])
    window = chat_window()
    if window and WINDOW not in once:
        # Offered once. So the project's own number stays, and if somebody removes ours, no update brings it back. Without
        # the record, nobody knows if that has happened, so nothing gets offered either. The factory itself has no record.
        once = [*once, WINDOW]
        text = desired[SETTINGS].decode()
        if (moved and not factory and files[MANIFEST] is None) or names_window(parse(text, SETTINGS)):
            window = None
        else:
            desired[SETTINGS] = insert(text, (), WINDOW, window).encode()
    else:
        window = None
    agents = files["AGENTS.md"]
    # Whoever had to delete our old files by hand, because the move stopped at a changed one, needs the list, too.
    had_ours = old_layout or not moved and (any(line.rstrip() in OLD_POINTERS for line in (agents or b"").split(b"\n"))
                                            or any(json.dumps(hook).encode() in (files[SETTINGS] or b"") for hook in OLD_HOOKS))
    desired["AGENTS.md"] = with_pointer(None if agents is None else with_new_line(agents))
    if "BRAIN.md" in files:
        desired["BRAIN.md"] = brain_starter()
    accounts = factory_config().parent / "template" / "ACCOUNTS.md"
    if "ACCOUNTS.md" in files and os.path.lexists(accounts):
        if accounts.is_symlink():
            raise ValueError("Linked account starter")
        desired["ACCOUNTS.md"] = accounts.read_bytes()
    if "README.md" in files:
        desired["README.md"] = (TEMPLATE / "README.md").read_bytes()
    ignore = files[".gitignore"]
    if ignore is None and empty:
        # Our first draft also keeps keys and personal settings out of Git.
        ignore = (TEMPLATE / ".gitignore").read_bytes()
    wanted = [] if any(line.strip() == b"!/.board/" for line in (ignore or b"").splitlines()) else ["!/.board/"]
    wanted += [rule for rule in exceptions([*desired] if factory else [*desired, MANIFEST]) if rule not in wanted]
    desired[".gitignore"] = append(ignore or b"", wanted) if wanted else ignore
    version = checksum(json.dumps({name: checksum(text) for name, text in ours.items()}, sort_keys=True).encode())
    recorded = [name for name in (*ours, *starters) if name in desired]
    if not factory:
        desired[MANIFEST] = (json.dumps({"layout": 2, "version": version, "sha256": {
            name: checksum(desired[name]) for name in recorded}, **({"once": once} if once else {})}, indent=2) + "\n").encode()

    changes = {}
    # Every old path keeps working while this writes: first the new files, then what leads to them, the signpost last.
    order = [*texts, VALUES, *(name for name in starters if name != "BOARD.md"), *OUTSIDE, SETTINGS, "AGENTS.md",
             ".gitignore", "BRAIN.md", "ACCOUNTS.md", "README.md", MANIFEST, "BOARD.md"]
    for name in order:
        if name not in desired:
            continue
        old, data = files[name], desired[name]
        if old is not None:
            if lf(old) == lf(data) and (not name.endswith(".sh") or Path(name).stat().st_mode & 0o100):
                continue
            if b"\r\n" in old and name in recorded:
                data = lf(data).replace(b"\n", b"\r\n")
        changes[name] = data
    if args.apply and changes:
        # In a project that has moved, files of ours that somebody has deleted just come back. Everything else has to be
        # committed first.
        for line in git("status", "--porcelain", "--untracked-files=normal", "-z").split(b"\0"):
            if line and not (moved and line[:2].strip() == b"D" and was_ours(os.fsdecode(line[3:]), ours)):
                raise ValueError("Use a clean checkout before applying")
    if not args.paths:
        if old_layout:
            print("This moves the project to the new layout. Nothing gets deleted, and its own files stay as they are.")
        for name in changes:
            print("create" if files[name] is None else "update", name)
        if not changes:
            print("Up to date.")
    if args.apply and changes:
        replace(files, changes)
    if args.paths:
        for name in changes:
            print(name)
    if window:
        print(f"Claude's chats in this project get up to {window:,} tokens before a summary ({WINDOW} in {SETTINGS}). Longer "
              "chats use up more of a plan. " + (f"The number comes from this factory's {WINDOW_SETTING}." if factory else
              "You can change the number or remove it, and no update brings it back."), file=sys.stderr)
    if changes and not empty and not os.path.lexists("ACCOUNTS.md") and accounts.is_file():
        print("This project has no ACCOUNTS.md, and nothing was planned for it. The draft for new projects could contradict how "
              f"agents commit and sign in here already. To use some of it, write a file of your own. The draft: {printable(accounts)}", file=sys.stderr)
    report(old_layout, had_ours, set(names) - ({MANIFEST} if factory else set()), texts, {name: desired[name] for name in ("AGENTS.md", SETTINGS)})
    if changes and not args.paths:
        print("Done. Look at the changes and commit all of them together. After the merge, tell each agent in a post to get the newest version and to read the rules again." if args.apply
              else "This was only the plan, and nothing was changed. Add --apply to do it.")


def printable(name):
    # An agent reads this, too. So a file name can't make a line of its own or change the colors.
    return "".join(c if c.isprintable() else ascii(c)[1:-1] for c in str(name))


def report(just_moved, had_ours, names, texts, planned):
    """What a person should look at. It names files and lines, and never shows what's in them."""
    known = {Path(name) for name in names}

    def say(title, places=()):
        print("\n  ".join([title, *map(printable, places[:40])]), file=sys.stderr)
        if len(places) > 40:
            print(f"  and {len(places) - 40} more", file=sys.stderr)

    def text(path):
        try:
            return path.read_bytes() if path.is_file() and not path.is_symlink() else b""
        except OSError:
            say(f"This file can't be read, so nobody has looked at it: {printable(path)}")
            return b""

    if Path(".board").is_dir():
        others = [f"{path}/" if path.is_dir() else path for path in sorted(Path(".board").iterdir()) if path not in known]
        if others:
            say("Left alone, because it isn't ours:", others)
    if not had_ours:
        return
    old = re.compile(rb"(?<!\.board/)(?<![\w.-])(?:BOARD\.md|scripts/(?:board\.sh|after-summary\.py|handover\.sh)|"
                     rb"\.claude/rules/board\.md)")
    places = []
    # In a factory, nearly all such lines are in its own guides and tests, and they're right there.
    only = ("--", "AGENTS.md", "CLAUDE.md", "BRAIN.md") if in_factory() else ()
    for name in git("ls-files", "-z", *only).split(b"\0"):
        path = Path(os.fsdecode(name))
        # In a file that gets only a few lines of ours, everything else is the project's, too.
        if not name or (path in known and str(path) not in planned) or path.is_symlink() or not path.is_file():
            continue
        data = planned.get(str(path)) or (text(path) if path.stat().st_size <= 1_000_000 else b"")
        if b"\0" not in data:
            places += [f"{path}:{n}" for n, line in enumerate(data.split(b"\n"), 1) if old.search(line)]
    if places:
        say("These lines of the project still name an old place, and nothing here was changed. " + (
            "The old places keep working for now. Look at the lines when it suits you, and at the latest before you delete the "
            "files there:" if just_moved else "There's nothing of ours anymore at the old places, so correct the lines now:"), places)
        print("This shows them again, and also lines that are right already: git grep -nF -e BOARD.md -e scripts/board.sh "
              "-e scripts/after-summary.py -e scripts/handover.sh -e .claude/rules/board.md -- . ':!.board'", file=sys.stderr)
    drafts = json.loads((HERE / "legacy-templates.json").read_bytes()).get("CLAUDE.md", {})
    claude, rules = text(Path("CLAUDE.md")), texts[".board/claude-rules.md"]
    if checksum(claude) in drafts:
        say("CLAUDE.md has only text of ours from an earlier release, and nobody has added anything. It can go: what counts "
            "is in .board/claude-rules.md now, and without it, Claude loads AGENTS.md by itself.")
    elif (at := lf(claude).find(rules[rules.index(b"## Compact Instructions\n"):].strip())) >= 0:
        say(f"CLAUDE.md:{claude[:at].count(10) + 1} has our Compact Instructions. They're in .board/claude-rules.md now, so "
            "that section can go.")
    if not in_factory() and lf(text(Path("LICENSE"))) == texts[".board/LICENSE"]:
        say("LICENSE at the top is the one of the board files. They have their own in .board/ now. If the project's own code "
            "isn't meant to be under Apache 2.0, it can go.")


# While files get replaced, the originals lie in a private folder in this checkout's own Git folder, with all their
# permissions, and next to them a record of what each file was and will be. Git alone couldn't bring them back: it only
# knows if a file can be run, and nothing about a file that it ignores.
def area():
    return Path(os.fsdecode(git("rev-parse", "--absolute-git-dir").rstrip(b"\n"))) / "board-update"


def content(path):
    return [hashlib.sha256(Path(path).read_bytes()).hexdigest(), stat.S_IMODE(os.lstat(path).st_mode)]


def found(name):
    """What's at a path: None if there's really nothing, the content and the permissions of an ordinary file, or "other"
    for a folder, a link, or a path that leads through one. "Other" never fits a record."""
    for parent in Path(name).parents:
        if parent.is_symlink() or (os.path.lexists(parent) and not parent.is_dir()):
            return "other"
    if not os.path.lexists(name):
        return None
    return content(name) if stat.S_ISREG(os.lstat(name).st_mode) else "other"


@contextlib.contextmanager
def only_one():
    # Without this, a second run would take back what the first one is just doing.
    try:
        import fcntl
    except ImportError:  # Native Windows has no such lock. There, a person has to take care of it.
        yield
        return
    with open(area().with_name("board-update.lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise ValueError("Another run is working in this checkout right now") from None
        yield


def write_record(folder, record):
    new = folder / "record.new"
    with open(new, "w") as out:
        json.dump(record, out)
        out.flush()
        os.fsync(out.fileno())
    os.replace(new, folder / "record.json")


def head():
    return git("rev-parse", "-q", "--verify", "HEAD", codes=(0, 1)).decode().strip()


def recover():
    """Take back what an interrupted run did, or finish its cleaning up. If somebody has changed one of the files since
    then, stop and touch nothing. Returns whether there was such a run."""
    folder = area()
    if not folder.exists():
        return False
    with only_one():
        path = folder / "record.json"
        try:
            record = json.loads(path.read_bytes()) if path.exists() else None
        except ValueError:
            NOW["state"] = ""
            raise ValueError(f"An earlier run was interrupted, and its record is damaged: {path}. Maybe the computer went down. "
                             "The checkout was clean before that run, so Git has every file as it was. Look at git status, put "
                             f"back what that run has changed, and then delete {folder}. The old files are in there, too, with "
                             "their permissions") from None
        if record is None:
            result = "Nothing is left to do"  # It hadn't replaced anything yet, or was cleaning up already.
        elif record["done"]:
            result = "Everything that it wanted to change is there" if record["done"] is True else "Everything is taken back"
        elif settled(record):
            result = "Git has these files in another commit since then, so nothing is taken back"
        else:
            NOW["state"] = ""
            take_back(folder)
            result = "Everything that it did is taken back"
        shutil.rmtree(folder)
    NOW["state"] = "Nothing else was changed"
    print(f"An earlier run was interrupted. {result}.", file=sys.stderr)
    return True


def settled(record):
    """Whether somebody has committed, reset or pulled since the interrupted run. Then Git's files count, unless they are
    a mixture of before and after."""
    names = list(record["files"])
    if record["head"] == head() or git("status", "--porcelain", "--ignored", "--untracked-files=all", "--", *names):
        return False
    same = lambda now, was: now is was is None or (isinstance(now, list) and was is not None and now[0] == was[0])
    pairs = [(found(name), was) for name, was in record["files"].items() if not same(was["old"], was["new"])]
    return not (any(same(now, was["old"]) for now, was in pairs) and any(same(now, was["new"]) for now, was in pairs))


def take_back(folder):
    """Look at everything first, and only then touch something. What was never replaced stays as it is, because if it's
    different now, a person has changed it."""
    record = json.loads((folder / "record.json").read_bytes())

    def ours(name, was, touched):
        now, keep = found(name), folder / was["keep"] if was["keep"] else None
        if (folder / was["next"]).exists() or (now is None and keep is None):
            return False
        if now == was["new"]:
            return True
        # Back already, with the same content and permissions. If somebody has saved into the old file in the meantime, the
        # kept one has that, too.
        if keep and now in (was["old"], content(keep)):
            return False
        raise ValueError(f"{name} was changed since an interrupted run. {touched}. Move your version of it somewhere else"
                         + (f", copy {keep} to its place with its permissions (cp -p)" if keep else "") + ", and run this again. Then put your change "
                         "back in. If you've switched branches since then, switch back first")

    files = [(name, was) for name, was in reversed(record["files"].items()) if ours(name, was, "Nothing was touched")]
    for name, was in files:
        if not ours(name, was, "The way back has stopped there"):
            continue
        if was["keep"] is None:
            os.unlink(name)
        else:
            again = folder / "again"
            again.unlink(missing_ok=True)
            os.link(folder / was["keep"], again)
            os.replace(again, name)
    for name in reversed(record["made"]):
        with contextlib.suppress(OSError):
            os.rmdir(name)
    write_record(folder, {**record, "done": "taken back"})


def replace(files, changes):
    folder = area()
    with only_one():
        folder.mkdir(mode=0o700)
        try:
            if folder.stat().st_dev != Path(".").stat().st_dev:
                raise ValueError(f"{folder.parent} is on another disk than this checkout. Use an ordinary clone")
            record = {"done": False, "head": head(), "made": [], "files": {}}
            for i, (name, data) in enumerate(changes.items()):
                path, new = Path(name), folder / f"new-{i}"
                if read(name) != files[name]:
                    raise ValueError(f"{name} changed during planning")
                for parent in reversed(path.parents):
                    if not parent.exists() and str(parent) not in record["made"]:
                        record["made"].append(str(parent))
                new.write_bytes(data)
                mode = path.stat().st_mode if files[name] is not None else new.stat().st_mode
                if name.endswith(".sh"):
                    mode |= (mode & 0o444) >> 2
                new.chmod(mode & 0o777)
                keep = None
                if files[name] is not None:
                    keep = f"old-{i}"
                    os.link(path, folder / keep)
                # The copy is the same file under a second name, so what somebody saves into it later reaches it, too.
                # The record has the file as it is now.
                record["files"][name] = {"old": found(name), "new": content(new), "keep": keep, "next": new.name}
            write_record(folder, record)
            NOW["state"] = "Half of it is there. Once the cause is gone, run the same command again. It first takes everything back"
            try:
                for name in record["made"]:
                    os.mkdir(name)
                for name, was in record["files"].items():
                    # Between this look and the replacement, a small gap stays, and so it does on the way back. It's
                    # longer if the computer pauses this program there. The guide says that nobody should save meanwhile.
                    if found(name) != was["old"]:
                        raise ValueError(f"Somebody saved {name} just now. Run this again")
                    os.replace(folder / was["next"], name)
                check_visible(changes)
                if VALUES in changes:
                    values_from_json(read(VALUES))
                for name, was in record["files"].items():
                    if was["keep"] and content(folder / was["keep"]) != was["old"]:
                        raise ValueError(f"Somebody saved {name} just now. Run this again")
                write_record(folder, {**record, "done": True})
            except BaseException:
                take_back(folder)
                raise
        except BaseException:
            if not (folder / "record.json").exists() or json.loads((folder / "record.json").read_bytes())["done"]:
                NOW["state"] = "Everything is as before"
                shutil.rmtree(folder, ignore_errors=True)
            raise
        NOW["state"] = "Everything is written, and only the list at the end is missing"
        shutil.rmtree(folder, ignore_errors=True)


def check_visible(changes):
    hidden = ignored(changes)
    if hidden:
        raise ValueError("Ignored by Git: " + ", ".join(sorted(hidden)))
    if ".gitignore" in changes:
        # The checkout was clean. So a file that isn't ours and shows up now was hidden before, and could have a key in it.
        shown = {os.fsdecode(name) for name in git("ls-files", "-o", "--exclude-standard", "-z").split(b"\0") if name}
        if others := sorted(shown - set(changes)):
            raise ValueError(f"Git ignores {printable(others[0])} today, and with our lines in .gitignore, it wouldn't "
                             "anymore. Give that file a line of its own in .gitignore, commit it, and run this again")


def brain_starter():
    if Path(".project/PROJECT-BRAIN.md").is_file():
        return (b"# BRAIN.md\n\nThis repository keeps its project brain in "
                b"[`.project/PROJECT-BRAIN.md`](.project/PROJECT-BRAIN.md).\n")
    return (TEMPLATE / "BRAIN.md").read_bytes()


def factory_config():
    config = os.environ.get("BOARD_PRIVATE_CONFIG")
    if config and not Path(config).is_file():
        raise ValueError("Check BOARD_PRIVATE_CONFIG")
    return Path(config).absolute() if config else FACTORY / "private/config.json"


def chat_window():
    config = factory_config()
    if not config.is_file():
        return None
    window = parse(config.read_bytes(), config.name).get(WINDOW_SETTING)
    if window is not None and (type(window) is not int or window < 100_000):
        raise ValueError(f"{config.name}: {WINDOW_SETTING} has to be a whole number, and at least 100000")
    return window


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--apply", action="store_true", help="write a complete plan in a clean checkout")
    cli.add_argument("--onboard", action="store_true", help="for a project without our files. Takes its six values from the environment")
    cli.add_argument("--board-url-from-env", action="store_true",
                     help="store a marker instead of the board address (use for every public repository)")
    cli.add_argument("--paths", action="store_true", help="print only changed paths on stdout for the launcher")
    args = cli.parse_args()
    sys.stdout.reconfigure(line_buffering=True)  # Or everything on stderr comes first in a pipe, which is what agents see.
    if not os.path.lexists(".git") or git("rev-parse", "--show-prefix").strip():
        raise ValueError("Run from the project checkout root")
    if args.apply:
        NOW["state"] = "Nothing was changed"
        if recover():
            # A person sees what has happened, and can look at the project as it was before.
            raise ValueError("The earlier run was interrupted, so this one only looked after that. Run the same command again")
    elif area().exists():
        raise ValueError("An earlier run was interrupted. Run the same command again, with --apply. It first takes back what "
                         "that one did")
    install(args, which_layout(args.onboard))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RecursionError, KeyboardInterrupt) as exc:
        reason = "it was interrupted" if isinstance(exc, KeyboardInterrupt) else str(exc)
        sys.exit(f"Board installation stopped: {reason}" + (f"\n{NOW['state']}." if NOW["state"] else ""))
