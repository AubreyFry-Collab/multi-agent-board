"""Terminal handling shared by Codex Cloud creation and archiving."""
import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import termios
import time

UUID = b"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
# No words come before it on its line, because Codex can also print the thread's title.
SESSION_ID = re.compile(rb"^[^\w\n]*Session ID:\s*(" + UUID + rb")\b", re.M)
TUI_CLOSED = b"\x1b[?2004l"  # Codex turns bracketed paste off before it prints its last lines.
CONTROL_CODES = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
ROWS, COLS = 50, 200


ESC = b"\x1b"
ST = ESC + b"\\"


def terminal_queries(buf):
    """Yield (end_offset, reply) for complete terminal queries in buf."""
    found = []
    i = 0
    while True:
        i = buf.find(ESC, i)
        if i < 0 or i + 1 >= len(buf):
            return found
        kind = buf[i + 1:i + 2]
        if kind == b"[":
            j = i + 2
            while j < len(buf) and (0x30 <= buf[j] <= 0x3F):
                j += 1
            while j < len(buf) and (0x20 <= buf[j] <= 0x2F):
                j += 1
            if j >= len(buf):
                return found
            params, final = buf[i + 2:j], buf[j:j + 1]
            reply = None
            if final == b"n" and params in (b"6", b"?6"):
                reply = ESC + b"[1;1R"
            elif final == b"n" and params == b"5":
                reply = ESC + b"[0n"
            elif final == b"c":
                if params == b">":
                    reply = ESC + b"[>0;0;0c"
                elif params in (b"", b"0"):
                    reply = ESC + b"[?1;2c"
            elif final == b"u" and params == b"?":
                reply = ESC + b"[?0u"
            if reply:
                found.append((j + 1, reply))
            i = j + 1
            continue
        if kind == b"]":
            ends = [e for e in (buf.find(b"\x07", i + 2), buf.find(ST, i + 2)) if e >= 0]
            if not ends:
                return found
            end = min(ends)
            body = buf[i + 2:end]
            if body in (b"10;?", b"11;?"):
                found.append((end, ESC + b"]" + body[:2] + b";rgb:0000/0000/0000" + ST))
            i = end + 1
            continue
        if kind == b"P":
            end = buf.find(ST, i + 2)
            if end < 0:
                return found
            if buf[i + 2:end].startswith(b"+q"):
                found.append((end, ESC + b"P0+r" + ST))
            i = end + 2
            continue
        i += 2


def answer_queries(fd, data, pending):
    """Reply to terminal capability queries so the TUI does not stall."""
    buf = pending + data
    consumed = 0
    for end, reply in terminal_queries(buf):
        consumed = end
        try:
            os.write(fd, reply)
        except OSError:
            break
    # Keep an unfinished trailing escape sequence for the next read.
    tail = buf[consumed:]
    cut = tail.rfind(ESC)
    return tail[cut:] if cut >= 0 and len(tail) - cut <= 64 else b""


def read_some(fd, timeout):
    ready, _, _ = select.select([fd], [], [], timeout)
    if fd not in ready:
        return b""
    try:
        return os.read(fd, 65536)
    except OSError as error:
        if error.errno == errno.EIO:  # Linux reports EIO when the child closes the PTY.
            return None
        raise


def child_exited(pid):
    try:
        done, status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        return True, None
    return (done == pid), status


def stop_child(pid, fd):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        exited, _ = child_exited(pid)
        if exited:
            return
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            return
        deadline = time.time() + 3
        while time.time() < deadline:
            data = read_some(fd, 0.2)
            if data is None:
                break
            if child_exited(pid)[0]:
                return


def open_terminal(command, env):
    env["TERM"] = "xterm-256color"
    env["SHELL"] = "/bin/bash"
    home = env.get("HOME")
    if home:
        env["PATH"] = home + "/.local/bin:" + env.get("PATH", "/usr/local/bin:/usr/bin:/bin")

    pid, fd = pty.fork()
    if pid == 0:
        try:
            if home and os.path.isdir(home):
                os.chdir(home)
            os.closerange(3, 256)  # For example the launch lock of swarm-start.sh.
            os.execve(command[0], command, env)
        finally:
            os._exit(127)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    return pid, fd
