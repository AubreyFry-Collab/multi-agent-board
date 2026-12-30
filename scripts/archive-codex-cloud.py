#!/usr/bin/env python3
"""Archive one approved Codex Cloud thread. Exit 0 for verified archive, 3 for an explicit missing ID."""
import codecs
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata

from codex_pty import (COLS, ROWS, CONTROL_CODES, TUI_CLOSED, UUID, answer_queries,
                       child_exited, open_terminal, read_some, stop_child)

# Codex repaints only the cells that changed, including the selection arrows.
# Match the visible footer, never a substring in the thread or a past frame.
ESCAPE = re.compile(r"\x1b(?:\[([0-?]*[ -/]*)([@-~])|(?:\]|P)([^\x07\x1b]*)(?:\x07|\x1b\\)|([78=>]))")
# The last part is the thread's title. A new thread doesn't have one yet.
STATUS = re.compile(r"GPT-[^·]+ · /workspace(?: · .+)?")
PROMPT = "› Ask Codex to do anything"
SHORTCUTS = re.compile(r"← for agents · \? for shortcuts(?: ⚠ 1 warning · f2 to view)?")
MENU = ["› /archive archive this session", "› /archive"]
QUESTION = ["Archive this session?", "Are you sure? This will archive the current session"]
NO = "1. No, don't archive Return to the current session"
YES = "2. Yes, archive Archive this session now"
HINT = "enter select · esc back"
ARCHIVED = ["This thread was archived u to unarchive",
            "Press U to unarchive this thread and continue here.",
            "u unarchive ←/esc command center ^c/q exit ^t transcript"]


# Codex opens the thread twice. Each time, it has this long to load and to answer the keys. It needed about 2 seconds.
ANSWER = 10
# The overview appears before the thread is really archived. Leaving after 0.1 seconds interrupted that.
SETTLE = 3
# On the way out, Codex asks the terminal something first and gets no answer.
LEAVE = 5
# All of that has to fit into the 40 seconds for one thread in swarm-clear.mjs and swarm-delete.sh.


class UnknownScreen(Exception):
    pass


class Unconfirmed(Exception):
    """Carries one fixed word that says where it stopped."""


class ThreadGone(Exception):
    pass


class Screen:
    def __init__(self):
        self.lines = [[" "] * COLS for _ in range(ROWS)]
        self.row = self.col = 0
        self.saved = (0, 0)
        self.decoder = codecs.getincrementaldecoder("utf8")()
        self.pending = ""
        self.idle = self.updating = False
        self.cursor_visible = None

    def control(self, params, key):
        # DECRQM only asks about a mode. Even an unfamiliar mode number
        # changes no cells and needs no reply. Other controls still fail closed.
        if key == "p" and re.fullmatch(r"\??[0-9]+\$", params):
            return
        if key in "mnct" or (key == "u" and params.startswith(("?", ">", "<"))):
            return
        if key in "hl" and params.startswith("?"):
            if params == "?25":
                self.cursor_visible = key == "h"
            if params == "?2026":
                self.updating = key == "h"
            if params in ("?1049", "?47", "?1047"):
                self.lines = [[" "] * COLS for _ in range(ROWS)]
                self.row = self.col = 0
            return
        if key == "q" and params.endswith(" "):
            return
        args = [int(n or 0) for n in params.split(";")]
        n = args[0] or 1
        if key in "Hf":
            self.row, self.col = n - 1, ((args + [1])[1] or 1) - 1
        elif key in "ABCD":
            self.row += {"A": -n, "B": n}.get(key, 0)
            self.col += {"C": n, "D": -n}.get(key, 0)
        elif key == "s" and not params:
            self.saved = self.row, self.col
        elif key == "u" and not params:
            self.row, self.col = self.saved
        elif key == "G":
            self.col = n - 1
        elif key == "d":
            self.row = n - 1
        elif key in "JK" and args[0] in (0, 1, 2):
            for i, line in enumerate(self.lines):
                if i == self.row:
                    lo = self.col if args[0] == 0 else 0
                    hi = self.col + 1 if args[0] == 1 else COLS
                    line[lo:hi] = [" "] * (hi - lo)
                elif key == "J" and (args[0] == 2 or (i > self.row) == (args[0] == 0)):
                    line[:] = [" "] * COLS
        elif key == "J" and args == [3]:
            return  # erase scrollback
        else:
            raise UnknownScreen("unknown screen control")
        self.row = max(0, min(self.row, ROWS - 1))
        self.col = max(0, min(self.col, COLS - 1))

    def feed(self, data):
        text = self.pending + self.decoder.decode(data)
        self.pending = ""
        pos = 0
        while pos < len(text):
            char = text[pos]
            if char == "\x1b":
                match = ESCAPE.match(text, pos)
                if not match:
                    self.pending = text[pos:]
                    if len(self.pending) > 4096:
                        raise UnknownScreen("unknown escape")
                    break
                params, key, body, simple = match.groups()
                if key:
                    self.control(params, key)
                elif simple == "7":
                    self.saved = self.row, self.col
                elif simple == "8":
                    self.row, self.col = self.saved
                elif body and body.startswith("7501;state="):
                    self.idle = body in ("7501;state=idle", "7501;state=idle:app=codex")
                pos = match.end()
                continue
            pos += 1
            if char == "\r":
                self.col = 0
            elif char == "\b":
                self.col = max(0, self.col - 1)
            elif char == "\n" or char >= " ":
                if char == "\n" or self.col >= COLS:
                    if char != "\n":
                        self.col = 0
                    if self.row == ROWS - 1:
                        self.lines.pop(0)
                        self.lines.append([" "] * COLS)
                    else:
                        self.row += 1
                if char != "\n" and not unicodedata.combining(char):
                    self.lines[self.row][self.col] = char
                    self.col += 2 if unicodedata.east_asian_width(char) in "WF" else 1
            elif char != "\a":
                raise UnknownScreen("unknown control")

    def dialog(self):
        # At 200 x 50 the confirmation covers a fixed 72 x 9 rectangle.
        # History can show through on either side. Check every row inside it,
        # including the blank rows and both selection markers.
        rows = [" ".join("".join(row[64:136]).split()) for row in self.lines[20:29]]
        top = ["", *QUESTION, "", ""]
        if rows == top + ["› " + NO, YES, "", HINT]:
            return "no"
        if rows == top + [NO, "› " + YES, "", HINT]:
            return "yes"
        return None

    def view(self):
        if self.pending or self.decoder.getstate()[0] or self.updating:
            return None
        rows = [" ".join("".join(row).split()) for row in self.lines]
        lines = [line for line in rows if line]
        if any("Command Center" in line for line in lines):
            return "overview"
        if any("Resuming session" in line for line in lines):
            return None
        if self.idle and lines[-3:] == ARCHIVED:
            return "archived"
        if not self.idle:
            return None
        if self.cursor_visible is False:
            # The real dialog leaves an empty composer underneath. It must
            # never count as a ready prompt, even for an unknown question.
            if rows[-3:-1] == [PROMPT, ""] and STATUS.fullmatch(rows[-1]):
                return self.dialog()
            return None
        if self.cursor_visible:
            if not STATUS.fullmatch(rows[-2]) or rows[-3]:
                return None
            if rows[-4] == PROMPT and SHORTCUTS.fullmatch(rows[-1]):
                return "ready"
            if rows[-6:-3] == [MENU[0], "", MENU[1]] and not rows[-1]:
                return "menu"
            return None
        # Compact footer layout with no cursor visibility changes.
        if lines and STATUS.fullmatch(lines[-1]):
            lines.pop()
            if lines[-1:] == [PROMPT]:
                return "ready"
        if lines[-2:] == MENU:
            return "menu"
        if lines[-5:] == QUESTION + ["› " + NO, YES, HINT]:
            return "no"
        if lines[-5:] == QUESTION + [NO, "› " + YES, HINT]:
            return "yes"
        return None


def wait_for(fd, screen, expected, deadline, loading=None):
    pending = startup = b""
    received = False
    while time.monotonic() < deadline:
        data = read_some(fd, 0.10)
        if data is None:
            # A missing thread must be the entire startup diagnostic for this ID.
            # Never interpret a line in a transcript, an HTTP error or a timeout as absence.
            if loading and len(startup) < 256 and startup.rstrip(b"\r\n") == b"Error: thread not found: " + loading.encode("ascii"):
                return "gone"
            raise Unconfirmed("closed")
        if data:
            received = True
            if loading:
                startup = (startup + data)[:256]
            try:
                screen.feed(data)
            except ValueError as error:  # Invalid UTF-8 or an unfamiliar cursor parameter.
                raise UnknownScreen() from error
            if screen.view() == "overview" and "overview" not in expected:
                raise UnknownScreen("unexpected overview")
            if loading:
                pending = answer_queries(fd, data, pending)
            continue
        # Wait for a quiet, complete frame before deciding which key is safe.
        view = screen.view()
        if view in expected and time.monotonic() < deadline:
            return view
        if view == "overview":
            break
    if received:
        raise UnknownScreen()
    raise TimeoutError()


def settle(fd):
    # Only read. The overview highlights a different thread, so nothing may be typed here.
    end = time.monotonic() + SETTLE
    while (left := end - time.monotonic()) > 0:
        if read_some(fd, left) is None:
            raise Unconfirmed("closed")


def leave(pid, fd, thread, verify):
    os.write(fd, b"\x03")
    end = time.monotonic() + LEAVE
    tail = b""
    while time.monotonic() < end:
        data = read_some(fd, 0.1)
        if data:
            tail += data
            if len(tail) > 65536:
                return False
        elif data is None:
            done, status = child_exited(pid)
            if done:
                if status != 0:
                    return False
                _, closed, output = tail.rpartition(TUI_CLOSED)
                lines = CONTROL_CODES.sub(b"", output).splitlines()
                ids = [line.strip() for line in lines if b"Session ID:" in line]
                if not verify and not ids:
                    return True  # The overview normally exits without a session ID.
                return bool(closed) and ids == [b"Session ID: " + thread.encode("ascii")]
            time.sleep(0.01)
    return False


def resume(command, verify):
    deadline = time.monotonic() + ANSWER
    pid, fd = open_terminal(command, dict(os.environ))
    leaving = False
    try:
        screen = Screen()
        initial = wait_for(fd, screen, {"archived", "ready"}, deadline, loading=command[-1])
        if initial == "gone":
            leaving = True
            while time.monotonic() < deadline:
                done, status = child_exited(pid)
                if done:
                    if status is not None and os.waitstatus_to_exitcode(status) == 1:
                        raise ThreadGone()
                    break
                time.sleep(0.01)
            raise Unconfirmed("exit")
        if initial == "ready":
            if verify:
                raise Unconfirmed("active")
            for key, view in [(b"/archive", "menu"), (b"\r", "no"), (b"\x1b[B", "yes"), (b"\r", "overview")]:
                if os.write(fd, key) != len(key):
                    raise ValueError("short write")
                wait_for(fd, screen, {view}, min(deadline, time.monotonic() + 2))
            # The overview highlights a DIFFERENT thread. No more input, even
            # terminal query replies, except the single interrupt in leave().
            leaving = True
            settle(fd)
        leaving = True
        if not leave(pid, fd, command[-1], initial == "archived"):
            raise Unconfirmed("exit")
        return initial == "archived"
    finally:
        if not leaving:
            try:
                os.write(fd, b"\x03")
                read_some(fd, 0.2)
            except OSError:
                pass
        stop_child(pid, fd)
        os.close(fd)


def archive(thread):
    if not re.fullmatch(UUID, thread.encode("ascii")):
        return False
    path = os.path.join(os.environ["HOME"], ".local/bin") + ":" + os.environ["PATH"]
    codex = shutil.which("codex", path=path)
    # Only return fixed reason codes and validated version numbers. Neither
    # the version command's raw output nor the terminal transcript may leave here.
    if not codex:
        print("version")
        return False
    try:
        result = subprocess.run([codex, "--version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=2, check=True)
    except (OSError, subprocess.SubprocessError):
        print("version")
        return False
    match = re.fullmatch(rb"codex-cli ((?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2})", result.stdout.strip())
    if not match:
        print("version")
        return False
    version = match[1].decode("ascii")
    if tuple(map(int, version.split("."))) < (0, 180, 0):
        print("old", version)
        return False
    command = [os.path.abspath(codex), "resume", "--cloud", thread]
    try:
        return resume(command, False) or resume(command, True)
    except UnknownScreen:
        print("screen", version)
    except TimeoutError:
        print("timeout", version)
    except Unconfirmed as reason:
        print(reason, version)
    return False


if __name__ == "__main__":
    try:
        sys.exit(0 if len(sys.argv) == 2 and archive(sys.argv[1]) else 1)
    except ThreadGone:
        sys.exit(3)
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(1)
