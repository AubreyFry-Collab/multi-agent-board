import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function executable(path, script) {
  writeFileSync(path, "#!/bin/bash\nset -eu\n" + script, { mode: 0o755 });
  return path;
}

for (const [scenario, login, expected, stderrOnly] of [
  ["stderr", "echo 'Logged in with fixture-account' >&2", true],
  ["stdout", "echo 'Logged in with fixture-account'", true],
  ["signed out", "echo 'Not logged in' >&2; exit 1", false],
  ["missing confirmation", "echo 'Not logged in' >&2", false],
  ["failed command", "echo 'Logged in with fixture-account' >&2; exit 1", false],
  ["version only on stderr", "echo 'Logged in'", false, "version"],
  ["PONG only on stderr", "echo 'Logged in'", false, "ping"],
]) {
  test("Codex updater scratch check: " + scenario, t => {
    const root = mkdtempSync(join(tmpdir(), "codex-update-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scratch = join(root, "scratch");
    mkdirSync(join(scratch, ".codex"), { recursive: true });
    writeFileSync(join(scratch, ".codex/auth.json"), "{}");
    const live = join(root, "live");
    const binary = version => join(root, "versions", version, "node_modules/.bin");
    mkdirSync(binary("1.0.0"), { recursive: true });
    mkdirSync(binary("2.0.0"), { recursive: true });
    const old = executable(join(binary("1.0.0"), "codex"), "echo 1.0.0");
    symlinkSync(old, live);
    const candidate = executable(join(binary("2.0.0"), "codex"), `
      case "$1" in
        --version) echo 2.0.0 ;;
        login) [[ $2 == status ]]; ${login} ;;
        exec) echo PONG ;;
        *) exit 2 ;;
      esac`);
    // Skip the scope and runuser options and execute the timed command locally.
    const runner = executable(join(root, "systemd-run"), `
      if [[ "$*" == *-${stderrOnly}.scope* ]]; then exec 1>&2; fi
      while [[ $1 != timeout ]]; do shift; done
      exec "$@"`);
    const result = spawnSync("bash", ["deploy/codex-cli-update/codex-cli-update.sh"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH, TMPDIR: root, CODEX_PREFIX: root, CODEX_LIVE_LINK: live,
        CODEX_SCRATCH_HOME: scratch, CODEX_SCRATCH_USER: userInfo().username,
        CODEX_STATE_DIR: join(root, "state"), SYSTEMD_RUN: runner,
        NPM: executable(join(root, "npm"), '[[ $1 == view ]] && echo 2.0.0'),
      },
    });
    assert.equal(result.status, expected ? 0 : 4);
    assert.equal(realpathSync(live), expected ? candidate : old);
    const state = readFileSync(join(root, "state/last-run.json"), "utf8");
    assert.doesNotMatch(result.stdout + result.stderr + state, /fixture-account|Not logged in/);
  });
}
