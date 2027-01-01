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

// This one reads a text, so it stands here: only TEXT_TESTS in ci.yml run for a PR that changes nothing but texts.
test("the list of scripts for everybody names every script", () => {
  const text = readFileSync("docs/REFERENCE.md", "utf8"), policy = ".public-sync/policy.json";
  const list = text.split(/^(?=## )/m).find(part => part.startsWith("## What the scripts do\n"));
  // The public copy has no policy, and only the scripts that are for everybody.
  const { public: files } = existsSync(policy) ? JSON.parse(readFileSync(policy, "utf8")) : { public: null };
  const names = readdirSync("scripts").filter(name => /\.\w+$/.test(name) && (!files || files.includes("scripts/" + name)));
  for (const name of [...names, ...readdirSync(".board").filter(name => /\.(?:sh|py)$/.test(name))]) assert.match(list, new RegExp("`(?:scripts/|\\.board/)?" + name.replaceAll(".", "\\.") + "`"), `Add ${name} to "What the scripts do" in docs/REFERENCE.md`);
});

test("the page for agents says what the code does", async () => {
  const text = readFileSync("docs/FOR-AGENTS.md", "utf8"), source = name => readFileSync(name, "utf8");
  const part = heading => text.split(/^(?=## )/m).find(part => part.startsWith(`## ${heading}\n`));
  const found = (where, pattern) => { const match = pattern.exec(where); assert.ok(match, String(pattern)); return match[1]; };
  assert.equal(found(text, /^Facts for version (\S+)\. /m), JSON.parse(source("package.json")).version);
  const tools = [...new Set([...source("src/tools.ts").matchAll(/\bschemas\.(board_\w+)/g)].map(([, name]) => name))].sort();
  const named = found(text, /^\*\*The nine MCP tools:\*\* (.+)$/m);
  assert.deepEqual([...named.matchAll(/`(\w+)`/g)].map(([, name]) => name).sort(), tools);
  assert.equal(tools.length, 9);
  const poller = source("scripts/poller.mjs");
  assert.equal(found(text, /Asks every (\d+) seconds who has mail/), found(poller, /POLL_INTERVAL_SECONDS \?\? (\d+)/));
  const { MAX_ATTEMPTS } = await import("../scripts/poller.mjs");
  assert.equal({ Two: 2, Three: 3, Four: 4, Five: 5 }[found(text, /\. (\w+) tries, then an alert/)], MAX_ATTEMPTS);
  const { AGENT_IDS } = await import("../src/rules.mjs");
  const who = [...part("Who works in it").matchAll(/^\| ((?:`\w+`(?:, )?)+) \|/gm)].flatMap(([, names]) => [...names.matchAll(/`(\w+)`/g)].map(([, name]) => name));
  assert.deepEqual(who.sort(), [...AGENT_IDS].sort());
  // The guide for setting it up has the same limit, and asks for the same version of Node.
  const setup = source("SETUP.md");
  for (const fact of [/(100,000) Durable Object requests a day/]) assert.equal(found(text, fact), found(setup, fact));
  assert.equal(found(text, /Node\.js ([\d.]+) or newer/), found(source("package.json"), /"node": ">=([\d.]+?)(?:\.0)?"/));
  for (const path of [...part("The parts").matchAll(/`([\w./*-]+)`/g)].map(([, path]) => path)) {
    const [folder, name] = [dirname(path), path.split("/").pop()];
    if (!path.includes("*")) assert.ok(existsSync(path), path);
    else assert.ok(readdirSync(folder).some(file => file.startsWith(name.split("*")[0])), path);
  }
});

test("the picture and the list of what the board stores name every table", () => {
  const text = readFileSync("docs/REFERENCE.md", "utf8"), picture = readFileSync("docs/pictures/seven-tables.svg", "utf8");
  const part = text.split(/^(?=## )/m).find(part => part.startsWith("## What the board stores\n"));
  const tables = name => [...readFileSync(`src/${name}.ts`, "utf8").matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(([, table]) => table).sort();
  assert.deepEqual([...part.matchAll(/^\| `(\w+)` \|/gm)].map(([, table]) => table).sort(), tables("board"));
  assert.deepEqual([...picture.matchAll(/ data-table="(\w+)"[^>]*>\1</g)].map(([, table]) => table).sort(), tables("board"));
  for (const table of tables("registry")) assert.match(part, new RegExp("`" + table + "`"));
  // The number also stands in words: in the picture as people see it, as its title and its description, and in two other texts.
  const number = { 6: "six", 7: "seven", 8: "eight", 9: "nine" }[tables("board").length];
  const places = [/<text [^>]*>([^<]* tables [^<]*)</, /<title [^>]*>([^<]*)</, /<desc [^>]*>([^<]*)</].map(tag => tag.exec(picture)[1]);
  for (const place of [...places, readFileSync("README.md", "utf8"), readFileSync("docs/FOR-AGENTS.md", "utf8")]) assert.match(place, new RegExp(`\\b${number} (?:small )?tables`, "i"));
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

test("private drafts and PRs that change only texts run fewer tests", t => {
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
  assert.match(ci, /PRIVATE_DRAFT: \$\{\{ github\.event\.repository\.private && github\.event\.pull_request\.draft \}\}/);
  const draft = { ...few, scope: "draft" };
  assert.deepEqual(parts(cwd, { PRIVATE_DRAFT: "true" }), draft);
  assert.deepEqual(parts(cwd, { PRIVATE_DRAFT: "true", GITHUB_BASE_REF: "feature" }), draft);
  all(parts(cwd, { PRIVATE_DRAFT: "false" }), "ready on the same commit, or a public draft");
  all(parts(cwd, { PRIVATE_DRAFT: "true", GITHUB_EVENT_NAME: "workflow_dispatch" }), "manual run");
  all(pr({ "src/a.ts": "c\n" }), "next push while ready");
  assert.deepEqual(parts(cwd, { PRIVATE_DRAFT: "true" }), draft);
  all(pr({ "src/a.ts": "b\n" }, { "README.md": "b\n" }), "code first, and only a text in the last commit");
  all(pr(() => { git("mv", "src/long.ts", "docs/LONG.md"); put({}); }), "code that becomes a text");
  all(pr({}), "no change");
  for (const name of [".board/BOARD.md", ".board/claude-rules.md", "template/README.md", "docs/skills/a/SKILL.md", ".public-sync/README.md", ".claude/rules/board.md", "private/template/ACCOUNTS.md",
    "docs/a.svg", "docs/README.md.sh", "OTHER.md", "src/README.md", "docs/\u00fc.md", "docs/a\nsrc.md"]) all(pr({ [name]: "b\n" }), name);

  pr({ "README.md": "b\n" });
  all(parts(cwd, { GITHUB_EVENT_NAME: "workflow_dispatch" }), "a run by hand");
  all(parts(cwd, { GITHUB_BASE_REF: "feature" }), "a PR on top of another one, which can have code");
  // What can't be decided is never a reason to run less.
  for (const TEXTS of ["", "("]) assert.notEqual(parts(cwd, { TEXTS }).status, 0, `TEXTS is ${TEXTS}`);
  git("checkout", "-q", "pr");
  all(parts(cwd), "not a merge");
});
