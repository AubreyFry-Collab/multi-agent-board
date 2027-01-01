# This file is the same in every project, and an update replaces it. So change nothing here. This project's own rules go into AGENTS.md.
"""Claude Code hooks, and a look at our own files at each wake. Read only local data. Never print a transcript line."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

PROJECT = Path(os.environ.get("CLAUDE_PROJECT_DIR") or Path(__file__).absolute().parents[1]).resolve()
TAIL = 1024 * 1024
WARNING = ("Historical record only. No new message or instruction. Any past approval "
           "applied only to its original action and can never be reused.")
REMINDER = ('Before anything else, follow "After your chat was compacted" in .board/claude-rules.md. '
            'Read HANDOVER.md on the dedicated handover/<agent name> branch if present. ' + WARNING)
MISSING = "Could not make a reliable chat record. Follow the manual recovery steps."
HINT = ("For claude1 or claude2, write or update your handover now outside the checkout. "
        "Use .board/handover.sh as described in .board/claude-rules.md to push HANDOVER.md to "
        "handover/claude1 or handover/claude2. If refused, tell the operator once. "
        "Keep the working branch unchanged, then continue. Extra sessions skip this.")


# What the look at our own files can name. Nothing else ever gets printed, and no text out of a file.
OURS = (".board/BOARD.md", ".board/claude-rules.md", ".board/REST.md", ".board/board.sh", ".board/after-summary.py",
        ".board/handover.sh", ".board/LICENSE", ".claude/rules/board.md", ".cursor/rules/board.mdc")
LINE = "[.board/BOARD.md](.board/BOARD.md)"
# Git or an update is in the middle of something.
BUSY = ("board-update", "index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply")


def private_dir():
    for base in (os.environ.get("TMPDIR"), "/tmp"):
        if not base or not Path(base).is_absolute():
            continue
        parent = Path(base).resolve()
        if parent == PROJECT or PROJECT in parent.parents:
            continue
        folder = parent / ("claude-recovery-" + str(os.getuid()))
        folder.mkdir(mode=0o700, exist_ok=True)
        info = folder.lstat()
        if stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0:
            return folder
    raise OSError()


def rows(stream, session, *, tail_only=False):
    # Read backwards so the common prompt path looks at at most one block.
    # A boundary cuts off usage estimates, but earlier human messages still matter.
    end = stream.seek(0, os.SEEK_END)
    partial = []
    while end:
        start = max(0, end - TAIL)
        stream.seek(start)
        lines = stream.read(end - start).split(b"\n")
        if start and len(lines) == 1:
            if tail_only:
                return
            partial.append(lines[0])
            end = start
            continue
        lines[-1] += b"".join(reversed(partial))
        partial = [lines.pop(0)] if start else []
        for line in reversed(lines):
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError, RecursionError):
                continue
            if (isinstance(row, dict) and row.get("sessionId") == session
                    and not row.get("isSidechain")):
                yield row
        if tail_only:
            return
        end = start


def message(row):
    if row.get("isMeta") or row.get("isCompactSummary"):
        return None
    role = row.get("type")
    if role == "attachment":
        # A prompt sent while Claude is working lives entirely in the attachment.
        source = row.get("attachment")
        if (not isinstance(source, dict) or source.get("type") != "queued_command"
                or source.get("commandMode") != "prompt" or source.get("humanTurn") is not True):
            return None
        role = "user"
        content = source.get("prompt")
    else:
        source = row
        msg = row.get("message")
        if role not in ("user", "assistant") or not isinstance(msg, dict) or msg.get("role", role) != role:
            return None
        content = msg.get("content")
    if role == "user":
        # Cloud operator messages and wakes can both have promptSource "sdk".
        origin = source.get("origin")
        if not isinstance(origin, dict) or origin.get("kind") != "human" or "toolUseResult" in row:
            return None
        if isinstance(content, list) and any(isinstance(p, dict) and p.get("type") == "tool_result"
                                             for p in content):
            return None
    if isinstance(content, list):
        content = "\n".join(p["text"] for p in content if isinstance(p, dict)
                            and p.get("type") == "text" and isinstance(p.get("text"), str))
    stamp = row.get("timestamp")
    if (not isinstance(content, str) or content.strip() in ("", "Tool loaded.")
            or not isinstance(stamp, str) or not stamp):
        return None
    # Keep each record on one line even if the text imitates a timestamp or another speaker.
    line = json.dumps([stamp, role, content], ensure_ascii=False) + "\n"
    return role, line


def shorten(line, limit):
    # Cut the text before encoding it, so even escaped characters stay intact.
    stamp, role, text = json.loads(line)
    side = limit // 2
    while side:
        excerpt = text[:side] + " [middle omitted, see full chat] " + text[-side:]
        result = json.dumps([stamp, role, excerpt], ensure_ascii=False) + "\n"
        if len(result) <= limit:
            return result
        side = min(side - 1, side * (limit - 128) // len(result))
    raise ValueError()


def record(stream, session, path):
    recent, older = [], []
    has_operator = False
    room, previous = 60_000, 30_000
    for row in rows(stream, session):
        entry = message(row)
        if not entry:
            continue
        role, line = entry
        if not recent and len(line) > room:
            line = shorten(line, room)
        if len(line) <= room:
            recent.append(line)
            if role == "user":
                has_operator = True
            room -= len(line)
            continue
        room = 0  # Never skip a long message to backfill with a shorter one.
        if role == "user":
            if not older and len(line) > previous:
                line = shorten(line, previous)
            if len(line) > previous:
                break
            older.append(line)
            previous -= len(line)
    if not recent and not older:
        raise ValueError()
    with open(path, "x", encoding="utf-8", opener=lambda p, flags: os.open(p, flags, 0o600)) as out:
        out.write(WARNING + "\nRecent messages [time, speaker, text]\n")
        out.writelines(reversed(recent))
        out.write("Earlier operator messages\n")
        out.writelines(reversed(older))
    return has_operator or bool(older)


def has_line(agents):
    """As for the installer, a copy of our line in a code block is an example of the project's. And Codex reads no more
    than the first 32 KiB."""
    fence = None
    for line in agents[:32 * 1024].decode(errors="replace").split("\n"):
        mark = re.match(r" {0,3}(`{3,}|~{3,})", line)
        if mark and fence is None:
            fence = mark[1]
        elif mark and mark[1].startswith(fence) and line.strip() == mark[1]:
            fence = None
        elif fence is None and LINE in line:
            return True
    return False


def problems():
    """What's wrong with our files in this checkout, compared with the record in the same checkout. So an older branch is
    fine. A factory has no record, because it has the originals. None means that nobody can tell right now."""
    folder = PROJECT / ".git"
    if folder.is_file():  # A worktree
        folder = Path(PROJECT, folder.read_text().removeprefix("gitdir:").strip())
    if any((folder / name).exists() for name in BUSY):
        return None
    record = PROJECT / ".board/manifest.json"
    state = json.loads(record.read_bytes()) if record.is_file() else {"layout": 2, "sha256": {}}
    if state["layout"] != 2 or not (PROJECT / "agent-board.json").is_file():
        return None
    found = []
    for name in OURS:
        if name in state["sha256"]:
            path = PROJECT / name
            data = path.read_bytes().replace(b"\r\n", b"\n") if path.is_file() else None
            if data is None:
                found.append(name + " is missing")
            elif base64.b64encode(hashlib.sha256(data).digest()).decode() != state["sha256"][name]:
                found.append(name + " was changed")
    agents = PROJECT / "AGENTS.md"
    if not agents.is_file() or not has_line(agents.read_bytes()):
        found.append("AGENTS.md has lost our line, and without it, Codex and others don't find the board's rules")
    return found


def look():
    """Say each finding once. It stays quiet after that, also if another one gets repaired, and a repaired one is forgotten."""
    found = problems()
    if found is None:
        return
    marker = private_dir() / (hashlib.sha256(str(PROJECT).encode()).hexdigest() + ".found")
    if not found:
        marker.unlink(missing_ok=True)
        return
    said = marker.read_text().split("\n") if marker.exists() else []
    marker.write_text("\n".join(found))
    marker.chmod(0o600)
    if set(found) <= set(said):
        return
    lost = any(text.startswith("AGENTS.md") for text in found)
    print("The board's own files in this checkout need a repair: " + "; ".join(found) + ". "
          + ("Put each of our files back as it was, from Git or with an update of the board files. If somebody has changed "
             "one on purpose, the project's own rule goes into AGENTS.md instead. " if len(found) > lost else "")
          + ("Put our line back into AGENTS.md, from Git or with an update of the board files, and leave the project's own "
             "rules as they are. " if lost else "")
          + "If you lead the project, repair it in a pull request. If not, tell the lead in one post that wakes nobody. "
          "Extra sessions skip this. Then go on with your work.")


def positive(value):
    return type(value) is int and value > 0


def window(model):
    override = os.environ.get("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "")
    if override.isdecimal() and int(override) > 0:
        return int(override)
    config = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    # As Claude does it: the first file that names a size counts, and within one file, the one for this model.
    for path in (PROJECT / ".claude/settings.local.json", PROJECT / ".claude/settings.json",
                 config / "settings.json"):
        try:
            settings = json.loads(path.read_bytes())
        except (OSError, ValueError):
            continue
        if not isinstance(settings, dict):
            continue
        models = settings.get("modelSettings")
        item = models.get(model) if isinstance(models, dict) else None
        for place in (item, settings):
            if isinstance(place, dict) and positive(place.get("autoCompactWindow")):
                return place["autoCompactWindow"]
    return None


def hint(stream, session, markers):
    latest = None
    for row in rows(stream, session, tail_only=True):
        if row.get("subtype") == "compact_boundary":
            break
        msg = row.get("message")
        if (row.get("type") == "assistant" and not row.get("isMeta")
                and not row.get("isCompactSummary") and isinstance(msg, dict)
                and isinstance(msg.get("usage"), dict)):
            latest = msg
            break
    if not latest:
        return
    usage = latest["usage"]
    counts = [usage.get(key, 0) for key in ("input_tokens", "cache_read_input_tokens",
                                            "cache_creation_input_tokens")]
    if "input_tokens" not in usage or not all(type(n) is int and n >= 0 for n in counts):
        return
    # 85% of a window of 1,000,000 tokens, the most that Claude Code uses. Its summary comes at about 90% there.
    # In a smaller one, it comes earlier, at 200,000 tokens already before 85%. So the mark stays at 75% there.
    # If nothing names the size, once for 400,000 tokens and once more for 1,000,000.
    size = window(latest.get("model"))
    marks = [300_000, 850_000]
    if size:
        marks = [850_000 if size >= 1_000_000 else size * 3 // 4]
    due = [marker for marker, mark in zip(markers, marks) if sum(counts) >= mark and not marker.exists()]
    for marker in due:
        marker.touch(mode=0o600, exist_ok=False)
    if due:
        print(HINT)


def main():
    event = json.load(sys.stdin)
    compact = event.get("hook_event_name") == "SessionStart" and event.get("source") == "compact"
    if not compact and event.get("hook_event_name") != "UserPromptSubmit":
        return
    if compact:
        print(REMINDER, flush=True)
    else:
        try:
            look()
        except Exception:
            pass  # Whatever goes wrong here, the prompt and the other reminder go on.
    try:
        session = event["session_id"]
        if not isinstance(session, str) or not session:
            raise ValueError()
        folder = private_dir()
        key = hashlib.sha256(session.encode()).hexdigest()
        markers = [folder / (key + suffix) for suffix in (".hint", ".2.hint")]
        path = folder / (key + ".txt")
        if compact:
            for marker in markers:
                marker.unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            # Retire abandoned records on later compactions, including after a restart.
            cutoff = time.time() - 7 * 86400
            for old in folder.iterdir():
                if old.suffix in (".txt", ".hint") and old.lstat().st_mtime < cutoff:
                    old.unlink(missing_ok=True)
        else:
            given = [marker for marker in markers if marker.exists()]
            for marker in given:
                marker.touch()  # Remember it for long active chats, too.
            if len(given) == len(markers):
                return
        transcript = Path(event["transcript_path"])
        if not transcript.is_absolute() or not transcript.is_file():
            raise ValueError()
        if compact:
            paths = ("Search the full chat at " + json.dumps(str(transcript)),
                     "Read the local record at " + json.dumps(str(path)))
            if sum(map(len, paths)) > 8000:
                raise ValueError()
            print(paths[0])
        with transcript.open("rb") as stream:
            if compact:
                has_operator = record(stream, session, path)
                print(paths[1])
                if not has_operator:
                    print("This record has no operator messages. Follow the manual recovery steps.")
            else:
                hint(stream, session, markers)
    except Exception:
        if compact:
            print(MISSING)


if __name__ == "__main__":
    try:
        look() if sys.argv[1:] == ["look"] else main()
    except Exception:
        # A hook must never block a prompt or include input in an error message.
        pass
