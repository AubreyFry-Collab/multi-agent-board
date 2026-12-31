import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { PROJECT_ID, validProject, validZone } from "../src/rules.mjs";

test("the shell launchers use the same project ID rule as the Worker", () => {
  for (const file of ["swarm-start.sh", "swarm-delete.sh"]) {
    const copies = readFileSync("scripts/" + file, "utf8").match(/\^\[a-z0-9\]\S*?\$/g);
    assert.ok(copies, file);
    for (const copy of copies) assert.equal(copy, PROJECT_ID.source, file);
  }
});

test("validZone accepts zone names only", () => {
  for (const zone of ["a", "zone-a", "0_x", "a".repeat(64)]) assert.equal(validZone(zone), true, zone);
  for (const zone of ["", "-a", "A", "a b", "a\n", "a".repeat(65), null, undefined, ["a"]]) assert.equal(validZone(zone), false);
});

test("validProject accepts board project IDs only", () => {
  for (const id of ["a", "agent-board", "0_x", "a".repeat(100)]) assert.equal(validProject(id), true, id);
  for (const id of ["", "-a", "A", "../a", "a b", "a\n", "a".repeat(101), null, undefined, ["a"]]) assert.equal(validProject(id), false);
});

// The step in ci.yml that decides which tests run, exactly as it is there.
const ci = readFileSync(".github/workflows/ci.yml", "utf8");
const setting = name => new RegExp(`^  ${name}: '?(.*?)'?$`, "m").exec(ci)[1];
const step = /\n {6}- id: parts\n {8}run: \|\n((?: {10}.*\n)+)/.exec(ci)[1].replace(/^ {10}/gm, "");
function parts(cwd, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ci-output-")), output = join(dir, "output");
  const run = spawnSync("bash", ["-e", "-c", step], { cwd, encoding: "utf8", env: {
    PATH: process.env.PATH, TEXTS: setting("TEXTS"), TEXT_TESTS: setting("TEXT_TESTS"), GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", ...env,
  } });
  const lines = existsSync(output) ? readFileSync(output, "utf8").trim().split("\n").map(line => line.split(/=(.*)/).slice(0, 2)) : [];
  rmSync(dir, { recursive: true });
  const { scope, tests } = Object.fromEntries(lines);
  return { status: run.status, scope, tests: tests && JSON.parse(tests) };
}

test("CI runs every test file exactly once", () => {
  const { scope, tests } = parts(".", { GITHUB_EVENT_NAME: "workflow_dispatch" });
  assert.equal(scope, "all tests");
  const words = tests.flatMap(part => spawnSync("bash", ["-c", `shopt -s extglob\nprintf '%s\\n' ${part}`], { encoding: "utf8" }).stdout.trim().split("\n"));
  // One file is split by the names of its tests: one part runs what the other one skips.
  const [only, others] = ["name", "skip"].map(kind => words.filter(word => word.startsWith(`--test-${kind}-pattern=`)).map(word => word.split("=")[1]));
  assert.equal(only.length, 1);
  assert.deepEqual(only, others);
  const files = readdirSync("test").filter(name => name.endsWith(".test.mjs")).map(name => "test/" + name);
  assert.deepEqual(words.filter(word => !word.startsWith("--")).sort(), [...files, "test/launchers.test.mjs"].sort());
  assert.ok(tests.includes(setting("TEXT_TESTS")));
});

test("only a PR that changes nothing but texts runs fewer tests", t => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-parts-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  const git = (...args) => {
    const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  };
  const put = files => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), text);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
  };
  git("init", "-q", "-b", "main");
  put({ "README.md": "a\n", "docs/A.md": "a\n", "src/a.ts": "a\n", "src/long.ts": "a long text\n".repeat(20) });
  git("tag", "start");
  // Each list has the PR's commits. In between, main gets a change of code that isn't the PR's.
  const pr = (...commits) => {
    git("checkout", "-q", "-B", "pr", "start");
    for (const commit of commits) typeof commit === "function" ? commit() : put(commit);
    git("checkout", "-q", "-B", "main", "start");
    put({ "src/main.ts": "main\n" });
    git("merge", "-q", "--no-ff", "-m", "merge", "pr");
    return parts(cwd);
  };
  const few = { status: 0, scope: "only the tests that read texts", tests: [setting("TEXT_TESTS")] };
  for (const files of [{ "README.md": "b\n" }, { "docs/NEW.md": "b\n", "SETUP.md": "b\n", ".project/ideas/x/A.md": "b\n", "private/DEPLOY.md": "b\n" }]) {
    assert.deepEqual(pr(files), few, JSON.stringify(files));
  }
  assert.deepEqual(pr(() => { git("rm", "-q", "docs/A.md"); put({}); }), few);

  const all = (result, about) => assert.deepEqual([result.status, result.scope, result.tests?.length > 5], [0, "all tests", true], about);
  all(pr({ "README.md": "b\n", "src/a.ts": "b\n" }), "a text and one line of code");
  all(pr({ "src/a.ts": "b\n" }, { "README.md": "b\n" }), "code first, and only a text in the last commit");
  all(pr(() => { git("mv", "src/long.ts", "docs/LONG.md"); put({}); }), "code that becomes a text");
  all(pr({}), "no change");
  for (const name of ["BOARD.md", "template/README.md", "docs/skills/a/SKILL.md", ".public-sync/README.md", ".claude/rules/board.md", "private/template/ACCOUNTS.md",
    "docs/a.svg", "docs/README.md.sh", "OTHER.md", "src/README.md", "docs/\u00fc.md", "docs/a\nsrc.md"]) all(pr({ [name]: "b\n" }), name);

  pr({ "README.md": "b\n" });
  all(parts(cwd, { GITHUB_EVENT_NAME: "workflow_dispatch" }), "a run by hand");
  all(parts(cwd, { GITHUB_BASE_REF: "feature" }), "a PR on top of another one, which can have code");
  // What can't be decided is never a reason to run less.
  for (const TEXTS of ["", "("]) assert.notEqual(parts(cwd, { TEXTS }).status, 0, `TEXTS is ${TEXTS}`);
  git("checkout", "-q", "pr");
  all(parts(cwd), "not a merge");
});
