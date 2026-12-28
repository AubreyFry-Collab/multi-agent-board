#!/usr/bin/env python3
"""Create a visible Codex Cloud thread with the interactive Codex TUI.

Interactive `codex --cloud` threads are created with the codex_cloud originator,
so they appear in the Codex web, desktop and mobile Recents. Threads created by
`codex exec --cloud` do not (openai/codex#65731). Wake an existing thread with
`codex exec resume --cloud <thread_id>`, which keeps it visible.

The TUI runs in a pseudo-terminal. After the first turn finishes, the script
quits the TUI and reads the "Session ID:" line it prints on exit. An agent's answer
can contain a line like that too, so only text after the TUI has closed counts.
Standard library only. Works for system users without a login shell.
"""
import argparse
import errno
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import sys
import termios
import time

UUID = b"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
# No words come before it on its line, because Codex can also print the thread's title.
SESSION_ID = re.compile(rb"^[^\w\n]*Session ID:\s*(" + UUID + rb")\b", re.M)
TURN_DONE = re.compile(rb"\x1b\]7501;state=done\b")
TUI_CLOSED = b"\x1b[?2004l"  # Codex turns bracketed paste off before it prints its last lines.
CONTROL_CODES = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
ROWS, COLS = 50, 200


class SpawnError(Exception):
    pass


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Create a visible Codex Cloud thread and print its thread ID.")
    parser.add_argument("--env", default=os.environ.get("CODEX_CLOUD_ENV_ID"),
                        help="saved Cloud environment ID (default: CODEX_CLOUD_ENV_ID)")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--prompt", help="initial prompt")
    source.add_argument("--prompt-file", help="read the initial prompt from this file")
    parser.add_argument("--model", help="model passed to Codex as --model")
    parser.add_argument("--codex-bin", default="codex", help="Codex executable (default: codex)")
    parser.add_argument("--timeout", type=float, default=180,
                        help="seconds to wait for the first turn to finish (default: 180)")
    parser.add_argument("--json", action="store_true", help="print a JSON result")
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if args.prompt is not None:
        prompt = args.prompt
    elif args.prompt_file is not None:
        try:
            with open(args.prompt_file, encoding="utf-8") as handle:
                prompt = handle.read()
        except OSError:
            raise SpawnError("cannot read the prompt file")
    elif not sys.stdin.isatty():
        prompt = sys.stdin.read()
    else:
        parser.error("provide --prompt, --prompt-file or a prompt on stdin")
    prompt = prompt.strip()
    if not prompt:
        parser.error("the prompt is empty")
    args.prompt = prompt
    return args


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


def last_lines(raw):
    """Return what Codex printed after its first turn ended and the TUI closed, or None before that."""
    done = TURN_DONE.search(raw)
    closed = raw.find(TUI_CLOSED, done.end()) if done else -1
    return raw[closed:] if closed >= 0 else None


def session_id(raw):
    """Return the ID that Codex printed when it closed, or None."""
    ids = SESSION_ID.findall(CONTROL_CODES.sub(b"", last_lines(raw) or b""))
    return ids[-1].decode("ascii").lower() if ids else None


def spawn(args):
    codex = shutil.which(args.codex_bin, path=(os.environ.get("HOME", "") + "/.local/bin:" + os.environ.get("PATH", os.defpath)))
    if codex:
        codex = os.path.abspath(codex)
    if not codex:
        raise SpawnError("Codex executable not found")
    command = [codex, "--cloud", "--no-alt-screen"]
    if args.env:
        command += ["--env", args.env]
    if args.model:
        command += ["--model", args.model]
    command += ["--", args.prompt]

    env = dict(os.environ)
    for secret in ("TOKEN_ADMIN", "TOKEN_POLLER", "COS_WEBHOOK_SECRET", "CURSOR_API_KEY"):
        env.pop(secret, None)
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
            os.execve(codex, command, env)
        finally:
            os._exit(127)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))

    raw = bytearray()
    pending = b""
    started = time.time()
    finished = None
    quitting = None
    asked_again = False
    failure = None
    try:
        while True:
            now = time.time()
            if quitting is None and now - started > args.timeout:
                failure = "timed out waiting for the first turn to finish"
                break
            if quitting is not None and now - quitting > 20:
                failure = "Codex did not exit after the turn finished"
                break
            data = read_some(fd, 0.5)
            if data is None:
                break
            if data:
                raw += data
                pending = answer_queries(fd, data, pending)
            if finished is None and TURN_DONE.search(raw):
                finished = time.time()
            # Give the TUI a moment to settle after the turn, then quit.
            if finished is not None and quitting is None and time.time() - finished >= 2:
                try:
                    os.write(fd, b"\x03")
                except OSError:
                    pass
                quitting = time.time()
            elif quitting is not None and not asked_again and now - quitting > 5 and last_lines(raw) is None:
                # Send one extra interrupt, but only while the TUI is still open.
                asked_again = True
                try:
                    os.write(fd, b"\x03")
                except OSError:
                    pass
            if child_exited(pid)[0] and not data:
                break
    finally:
        stop_child(pid, fd)
        # Drain anything printed during shutdown.
        for _ in range(10):
            data = read_some(fd, 0.2)
            if not data:
                break
            raw += data
        os.close(fd)

    if failure:
        raise SpawnError(failure)
    if finished is None:
        raise SpawnError("Codex exited before the first turn finished")
    thread = session_id(raw)
    if not thread:
        raise SpawnError("Codex did not print a session ID on exit")
    return thread


def main(argv=None):
    try:
        args = parse_args(argv)
        thread = spawn(args)
    except SpawnError as error:
        print("Codex Cloud spawn failed: " + str(error), file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps({
            "thread_id": thread,
            "web_url": "https://chatgpt.com/local/" + thread,
            "desktop_url": "codex://threads/" + thread,
            "env_id": args.env,
        }))
    else:
        print(thread)
    return 0


if __name__ == "__main__":
    sys.exit(main())
