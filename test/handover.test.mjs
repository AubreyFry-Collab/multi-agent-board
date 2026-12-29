import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "handover-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = join(home, "work tree");
  const remote = join(home, "remote");
  const note = join(home, "prepared note");
  const helper = join(project, "scripts/handover.sh");
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
  mkdirSync(join(project, "scripts"), { recursive: true });
  copyFileSync("template/scripts/handover.sh", helper);
  function git(...args) {
    const result = spawnSync("git", args, { cwd: project, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git("init", "-q", "--bare", remote);
  git("init", "-q", "-b", "feature");
  git("config", "user.name", "Example");
  git("config", "user.email", "example@localhost");
  git("remote", "add", "origin", remote);
  git("add", "scripts");
  git("commit", "-qm", "feature");
  git("push", "-q", "origin", "feature");
  writeFileSync(join(project, "draft"), "staged");
  git("add", "draft");
  writeFileSync(join(project, "draft"), "unstaged");
  writeFileSync(note, "invented note\n", { mode: 0o600 });
  const run = (name, file = note) => spawnSync(helper, [name, file], { cwd: home, env, encoding: "utf8" });
  const state = () => [git("symbolic-ref", "HEAD"), git("rev-parse", "HEAD"),
    git("ls-remote", "origin", "refs/heads/feature"), git("diff"), git("diff", "--cached"),
    git("status", "--porcelain")];
  return { project, remote, note, git, run, state };
}

test("handover creates independent one-file histories without changing the checkout", t => {
  const { note, git, run, state } = fixture(t);
  const before = state();
  for (const seat of ["claude1", "claude2"]) {
    const result = run(seat);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /invented note/);
    git("fetch", "origin", "refs/heads/handover/" + seat);
    assert.equal(git("ls-tree", "-r", "--name-only", "FETCH_HEAD"), "HANDOVER.md");
    assert.equal(git("show", "FETCH_HEAD:HANDOVER.md"), "invented note");
    assert.equal(git("rev-list", "--count", "FETCH_HEAD"), "1");
  }
  const first = git("rev-parse", "origin/handover/claude1");
  writeFileSync(note, "Handover complete.\n");
  const update = run("claude1");
  assert.equal(update.status, 0, update.stderr);
  git("fetch", "origin", "refs/heads/handover/claude1");
  assert.equal(git("rev-parse", "FETCH_HEAD^"), first);
  assert.equal(git("show", "FETCH_HEAD:HANDOVER.md"), "Handover complete.");
  assert.equal(git("show", "origin/handover/claude2:HANDOVER.md"), "invented note");
  assert.deepEqual(state(), before);
});

test("handover rejects invalid inputs, unrelated branch contents and refused pushes", t => {
  const { project, remote, git, run, state } = fixture(t);
  const before = state();
  for (const name of ["", "claude3", "claude1/other", "main"]) assert.notEqual(run(name).status, 0);
  assert.notEqual(run("claude1", join(project, "draft")).status, 0);
  assert.notEqual(run("claude1", join(project, "absent")).status, 0);
  assert.equal(git("ls-remote", "origin", "refs/heads/handover/*"), "");
  git("push", "-q", "origin", "HEAD:refs/heads/handover/claude1");
  const other = git("ls-remote", "origin", "refs/heads/handover/claude1");
  assert.notEqual(run("claude1").status, 0);
  assert.equal(git("ls-remote", "origin", "refs/heads/handover/claude1"), other);
  writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho diagnostic >&2\nexit 1\n", { mode: 0o700 });
  const result = run("claude2");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /push refused.*operator once/i);
  assert.doesNotMatch(result.stdout + result.stderr, /diagnostic|invented note/);
  assert.equal(git("ls-remote", "origin", "refs/heads/handover/claude2"), "");
  assert.deepEqual(state(), before);
});
