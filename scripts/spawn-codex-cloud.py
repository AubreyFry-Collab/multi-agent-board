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
import json
import os
import re
import shutil
import sys
import time

sys.dont_write_bytecode = True  # Keep the launcher checkout clean.
from codex_pty import (CONTROL_CODES, SESSION_ID, TUI_CLOSED, answer_queries,
                       child_exited, open_terminal, read_some, stop_child)

TURN_DONE = re.compile(rb"\x1b\]7501;state=done\b")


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
    pid, fd = open_terminal(command, env)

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
