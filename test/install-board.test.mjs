import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  readlinkSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const installer = resolve("scripts/install-board.py");
const manifest = ".board/manifest.json";
const settings = ".claude/settings.json";
const rules = ".claude/rules/board.md";
const owned = ["BOARD.md", rules, "scripts/board.sh", "scripts/after-summary.py", "scripts/handover.sh"];
const coordinates = {
  PROJECT_ID: "a", PROJECT_NAME: "A & B", REPO_FULL_NAME: "example/a",
  TRUST_ZONE: "zone-a", CONNECTOR_NAME: "example connector", BOARD_URL: "https://board.invalid",
};
const fill = text => text.replace(/{{(\w+)}}/g, (_, key) => coordinates[key]);
const template = name => readFileSync(join("template", name), "utf8");

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), "board install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const env = { ...coordinates, HOME: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1",
    BOARD_PRIVATE_CONFIG: resolve("test/generic-config.json") };
  const git = (...args) => execFileSync("git", args, { env, cwd, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  function commit() {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  }
  function put(name, text) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
  const read = name => readFileSync(join(cwd, name), "utf8");
  function run(...args) {
    return spawnSync("python3", ["-IB", installer, ...args], { env, cwd, encoding: "utf8" });
  }
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { dir, cwd, env, git, put, read, commit, run, ok };
}

test("all agents get the same approval exceptions and recovery rules", () => {
  const board = template("BOARD.md").replace(/\s+/g, " ");
  const claude = template(rules).replace(/\s+/g, " ");
  const approval = board.match(/If approval rules differ, follow the stricter rule\..*?explicitly overrides BOARD\.md\./);
  assert.ok(approval);
  assert.ok(claude.includes(approval[0]));
  assert.match(board, /the files win/);
  assert.match(board, /Put what you will need again into the project's files/);
});

test("new project previews without writing, installs exact templates and never commits", t => {
  const { cwd, git, read, commit, ok } = project(t);
  assert.match(ok("--onboard"), /create BOARD.md/);
  assert.deepEqual(readdirSync(cwd), [".git"]);
  // The launcher pushes the new-project starter before configuring the board.
  writeFileSync(join(cwd, "CLAUDE.md"), template("CLAUDE.md"));
  commit();
  const before = git("rev-parse", "HEAD");
  ok("--onboard", "--apply");
  assert.equal(git("branch", "--show-current").trim(), "main");
  assert.equal(git("ls-files").trim(), "CLAUDE.md");
  assert.equal(git("rev-parse", "HEAD"), before);
  const record = JSON.parse(read(manifest));
  assert.deepEqual(Object.keys(record.sha256), owned);
  for (const name of owned) {
    const text = read(name);
    assert.equal(text, name === "BOARD.md" ? fill(template(name)) : template(name));
    assert.equal(record.sha256[name], createHash("sha256").update(text).digest("base64"));
    if (name.endsWith(".sh")) assert.ok(statSync(join(cwd, name)).mode & 0o100);
  }
  for (const name of ["CLAUDE.md", "AGENTS.md", settings, "BRAIN.md"]) assert.equal(read(name), template(name));
  commit();
  const head = git("rev-parse", "HEAD");
  assert.match(ok("--apply"), /Up to date/);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("rev-parse", "HEAD"), head);
});

test("an address kept in the environment survives updates and never enters the installed files", t => {
  for (const mode of ["onboard", "marker", "convert"]) {
    const { env, read, put, commit, ok, run } = project(t);
    const flag = "--board-url-from-env";
    const marker = "from the environment";
    if (mode === "marker") env.BOARD_URL = marker;
    if (mode === "convert") {
      ok("--onboard", "--apply");
      commit();
      const original = read("BOARD.md");
      put("BOARD.md", original + "Local addition\n");
      commit();
      assert.match(run(flag, "--apply").stderr, /BOARD.md was changed/);
      put("BOARD.md", original);
      commit();
      ok(flag, "--apply");
    } else {
      ok("--onboard", "--apply", ...mode === "marker" ? [] : [flag]);
    }
    assert.equal(read("BOARD.md"), fill(template("BOARD.md")).replace(coordinates.BOARD_URL, marker));
    for (const file of [...owned, manifest]) assert.ok(!read(file).includes(coordinates.BOARD_URL));
    commit();
    delete env.BOARD_URL;
    assert.equal(ok("--apply", "--paths"), "");
    env.BOARD_URL = coordinates.BOARD_URL + ":8443";
    assert.equal(ok("--paths"), "");
  }
  const { env, run } = project(t);
  for (const bad of ["from the environment ", "From the environment", "from environment"]) {
    env.BOARD_URL = bad;
    assert.match(run("--onboard").stderr, /HTTPS board origin/);
  }
});

test("an existing repository keeps CLAUDE.md absent and the pointer precedes a long rulebook", t => {
  const { cwd, put, read, commit, ok } = project(t);
  const rules = "A project rule\n".repeat(3500);
  put("AGENTS.md", rules);
  commit();
  ok("--onboard", "--apply");
  assert.equal(read("AGENTS.md"), template("AGENTS.md") + rules);
  commit();
  assert.equal(ok("--apply", "--paths"), "");
  assert.equal(existsSync(join(cwd, "CLAUDE.md")), false);
});

test("the pointer follows a heading or front matter and old instructions are identified", t => {
  for (const prefix of ["# Heading\n", "Title\n=====\n", "\uFEFF---\r\nname: Example\r\n---\r\n", "+++\ntitle = 'x'\n+++\n"]) {
    const { put, read, commit, run, ok } = project(t);
    const previous = "## Extra sessions\n\nKeep this project rule.\n";
    put("CLAUDE.md", previous);
    const instructions = "Instructions\n**Extra Claude sessions:** previous rules";
    put("AGENTS.md", prefix + instructions);
    commit();
    const result = run("--onboard", "--apply");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /CLAUDE\.md near '## Extra sessions'/);
    assert.equal(read("CLAUDE.md"), previous);
    const pointer = template("AGENTS.md").trim() + (prefix.includes("\r") ? "\r\n" : "\n");
    assert.match(result.stderr, /AGENTS\.md near 'Extra Claude sessions'/);
    assert.equal(read("AGENTS.md"), prefix + (prefix.includes("\r") ? "\r\n" : "\n") + pointer + instructions);
    commit();
    assert.equal(ok("--apply", "--paths"), "");
  }
});

test("a formatted pointer within 32 KiB stays in place, a later one stops the plan", t => {
  const { put, read, commit, ok, run, git } = project(t);
  const pointer = template("AGENTS.md");
  const formatted = "# Instructions\n\nRead this first.\n\n" + pointer + "\nProject rules\n";
  put("AGENTS.md", formatted);
  commit();
  ok("--onboard", "--apply");
  assert.equal(read("AGENTS.md"), formatted);
  commit();
  assert.equal(ok("--apply", "--paths"), "");
  const boundary = "x".repeat(32768 - pointer.trim().length - 1) + "\n" + pointer;
  put("AGENTS.md", boundary);
  commit();
  assert.equal(ok("--paths"), "");
  put("AGENTS.md", "x" + boundary);
  commit();
  assert.match(run("--apply").stderr, /32 KiB/);
  assert.equal(git("status", "--porcelain"), "");
});

test("links to project instructions and records stay untouched", t => {
  const { put, cwd, read, commit, ok } = project(t);
  put("AGENTS.md", "Keep this\n");
  put("goal.md", "Project goal");
  const links = { "CLAUDE.md": "AGENTS.md", "BRAIN.md": "goal.md", "ACCOUNTS.md": "elsewhere.md" };
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(cwd, name));
  commit();
  ok("--onboard", "--apply");
  commit();
  assert.equal(ok("--apply", "--paths"), "");
  for (const [name, target] of Object.entries(links)) assert.equal(readlinkSync(join(cwd, name)), target);
  assert.equal(read("CLAUDE.md"), template("AGENTS.md") + "Keep this\n");
  assert.equal(read("goal.md"), "Project goal");
  assert.ok(!existsSync(join(cwd, "elsewhere.md")));
});

test("a corrected coordinate refreshes just the manifest and never accepts unrelated edits", t => {
  const { put, read, commit, ok, run, git } = project(t);
  ok("--onboard", "--apply");
  commit();
  const corrected = read("BOARD.md").replace("REPO_FULL_NAME=example/a", "REPO_FULL_NAME=example/renamed");
  put("BOARD.md", corrected);
  commit();
  assert.equal(ok("--apply", "--paths"), manifest + "\n");
  assert.equal(read("BOARD.md"), corrected);
  commit();
  assert.equal(ok("--apply", "--paths"), "");
  put("BOARD.md", corrected.replace("example/renamed", "example/b") + "\nExtra rule\n");
  commit();
  assert.match(run("--apply").stderr, /BOARD.md was changed/);
  assert.equal(git("status", "--porcelain"), "");
});

test("updates add missing brain and account rules once, preserving project decisions", t => {
  const { dir, cwd, env, put, read, commit, ok } = project(t);
  ok("--onboard", "--apply");
  commit();
  rmSync(join(cwd, "BRAIN.md"));
  put(".project/PROJECT-BRAIN.md", "Goals");
  env.BOARD_PRIVATE_CONFIG = join(dir, "config.json");
  writeFileSync(env.BOARD_PRIVATE_CONFIG, "{}");
  mkdirSync(join(dir, "template"));
  writeFileSync(join(dir, "template/ACCOUNTS.md"), "Example account");
  commit();
  ok("--apply");
  assert.match(read("BRAIN.md"), /\.project\/PROJECT-BRAIN\.md/);
  assert.equal(read("ACCOUNTS.md"), "Example account");
  put("ACCOUNTS.md", "Project rules");
  put("BRAIN.md", "A real goal");
  commit();
  assert.equal(ok("--apply", "--paths"), "");
  assert.equal(read("ACCOUNTS.md"), "Project rules");
  assert.equal(read("BRAIN.md"), "A real goal");
});

test("existing rules, same-event hooks, unrelated settings and visible siblings survive", t => {
  const { cwd, git, put, read, commit, ok } = project(t);
  const long = "Keep me\r\n".repeat(1600);
  const hook = { matcher: "compact", hooks: [{ type: "command", command: "local" }] };
  const defaults = JSON.parse(template(settings)).hooks;
  put("CLAUDE.md", long);
  put("AGENTS.md", long + "tail");
  put("BRAIN.md", "Keep the goal");
  put(settings, JSON.stringify({ other: true, hooks: {
    SessionStart: [hook], UserPromptSubmit: defaults.UserPromptSubmit, Stop: [hook],
  } }));
  put(".gitignore", ".claude/rules/board.md\n");
  put(".claude/rules/local.md", "keep");
  commit();
  ok("--apply", "--onboard");
  assert.equal(read("CLAUDE.md"), long);
  assert.equal(read("AGENTS.md"), template("AGENTS.md").trim() + "\r\n" + long + "tail");
  assert.equal(read("BRAIN.md"), "Keep the goal");
  assert.deepEqual(JSON.parse(read(settings)), { other: true, hooks: {
    SessionStart: [hook, ...defaults.SessionStart], UserPromptSubmit: defaults.UserPromptSubmit, Stop: [hook],
  } });
  assert.equal(read(".gitignore"), ".claude/rules/board.md\n!/.claude/rules/board.md\n");
  assert.ok(existsSync(join(cwd, rules)));
  commit();
  assert.equal(ok("--apply", "--paths"), "");
  assert.equal(git("status", "--porcelain"), "");
});

test("new hook groups follow local indentation and line endings without reprinting project settings", t => {
  for (const [step, nl] of [["    ", "\n"], ["\t", "\r\n"]]) {
    const { put, read, commit, ok } = project(t);
    const local = { hooks: [{ type: "command", command: "local setup" }] };
    const format = data => JSON.stringify(data, null, step).replaceAll("\n", nl) + nl;
    const original = { limit: 1, hooks: { SessionStart: [local], Stop: [] } };
    const originalText = data => format(data).replace('"limit": 1', '"limit": 1.000');
    put(settings, originalText(original));
    commit();
    ok("--onboard", "--apply");
    const required = JSON.parse(template(settings)).hooks;
    original.hooks.SessionStart.push(...required.SessionStart);
    original.hooks.UserPromptSubmit = required.UserPromptSubmit;
    assert.equal(read(settings), originalText(original));
    commit();
    assert.equal(ok("--paths"), "");
  }
});

test("hook insertion preserves unrelated JSON text, nested keys and numeric precision", t => {
  for (const suffix of ["", ', "hooks": {}', ', "hooks": {"Stop": [], "SessionStart": []}']) {
    const { put, read, commit, ok } = project(t);
    const original = '{"custom":{"hooks":[]}, "number":0.12345678901234567890';
    put(settings, original + suffix + "}\r\n");
    commit();
    ok("--onboard", "--apply");
    assert.ok(read(settings).startsWith(original));
    assert.ok(read(settings).endsWith("}\r\n"));
    assert.equal(JSON.parse(read(settings)).hooks.SessionStart.length, 1);
    commit();
    assert.equal(ok("--apply", "--paths"), "");
  }
});

test("opening an ignored parent exposes only the installation files", t => {
  const { put, git, commit, ok, run } = project(t);
  put(".gitignore", ".claude/\nscripts/\n.board/\n");
  put(".claude/settings.local.json", "{}");
  put("scripts/local", "hidden");
  commit();
  assert.match(run("--onboard").stderr, /save a copy of their own \.claude\/settings\.json/);
  ok("--onboard", "--apply");
  const files = git("ls-files", "--others", "--exclude-standard").trim().split("\n");
  for (const name of [...owned, manifest, settings]) assert.ok(files.includes(name), name);
  assert.ok(!files.includes("scripts/local"));
  assert.ok(!files.includes(".claude/settings.local.json"));
  assert.equal(git("check-ignore", ".claude/rules/local.md").trim(), ".claude/rules/local.md");
});

test("personal and local Git exclusions never become project ignore rules", t => {
  for (const local of [true, false]) {
    const { put, dir, git, read, commit, run } = project(t);
    const source = local ? ".git/info/exclude" : join(dir, "personal rules");
    if (local) put(source, ".claude/\n");
    else {
      writeFileSync(source, ".claude\n");
      git("config", "--global", "core.excludesFile", source);
    }
    put(".gitignore", "temp/\n");
    commit();
    for (const args of [[], ["--apply"]]) {
      const result = run("--onboard", ...args);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(source), result.stderr);
      assert.equal(read(".gitignore"), "temp/\n");
      assert.equal(git("status", "--porcelain"), "");
    }
  }
});

test("an absent directory with ignored contents retains project exceptions", t => {
  const { put, git, commit, ok, read } = project(t);
  const original = "**/.claude/*\n!/.claude/settings.json\n!/.claude/local.md\n";
  put(".gitignore", original);
  commit();
  ok("--onboard", "--apply");
  assert.equal(read(".gitignore"), original + "!/.claude/rules/\n/.claude/rules/*\n!/.claude/rules/board.md\n");
  put(".claude/local.md", "project");
  assert.ok(git("ls-files", "--others", "--exclude-standard").includes(".claude/local.md"));
});

test("a nested ignore rule that cannot be undone from the root stops even the preview", t => {
  const { put, git, commit, run } = project(t);
  put("scripts/.gitignore", "board.sh\n");
  commit();
  for (const args of [[], ["--apply"]]) {
    const result = run("--onboard", ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Ignored by Git: scripts\/board\.sh/);
    assert.equal(git("status", "--porcelain"), "");
  }
});

test("legacy Windows checkout in a depth-one clone upgrades without consulting history", t => {
  const { cwd, dir, put, commit, git, env } = project(t);
  // An older release that the installer knows, with the 13 places for coordinates from before the split.
  const old = template("BOARD.md").replace(/## Project instructions[^]*?## Interface by harness/, "## Interface by harness")
    .replace("unless the operator approved an exception under [Project instructions](#project-instructions)",
      'unless the operator loosened that under "Review" in [BRAIN.md](BRAIN.md)')
    .replace("[.claude/rules/board.md](.claude/rules/board.md)", "[CLAUDE.md](CLAUDE.md)");
  const release = join(dir, "release");
  for (const path of ["template", "scripts/install-board.py"]) cpSync(resolve(path), join(release, path), { recursive: true });
  const known = JSON.parse(readFileSync("scripts/legacy-templates.json", "utf8"));
  known["BOARD.md"][createHash("sha256").update(old).digest("base64")] = [...old.matchAll(/{{\w+}}/g)].map(m => m.index);
  writeFileSync(join(release, "scripts/legacy-templates.json"), JSON.stringify(known));
  put("BOARD.md", fill(old).replaceAll("\n", "\r\n"));
  put("scripts/board.sh", template("scripts/board.sh").replaceAll("\n", "\r\n"));
  commit();
  put("CLAUDE.md", "old embedded instructions");
  commit();
  const clone = join(dir, "shallow");
  git("clone", "-q", "--depth=1", pathToFileURL(cwd).href, clone);
  execFileSync("python3", ["-IB", join(release, "scripts/install-board.py"), "--apply"], { cwd: clone, env, stdio: "pipe" });
  assert.equal(readFileSync(join(clone, "BOARD.md"), "utf8"), fill(template("BOARD.md")).replaceAll("\n", "\r\n"));
  assert.equal(readFileSync(join(clone, "CLAUDE.md"), "utf8"), "old embedded instructions");
});

test("unknown legacy files, invalid settings, links and duplicate keys stop the entire plan", t => {
  for (const [name, text] of [
    ["BOARD.md", fill(template("BOARD.md")) + "custom\n"],
    ["scripts/board.sh", "#!/bin/bash\n# Board helper\ncustom\n"],
    [rules, "local rules"], [manifest, "{}"], [settings, "{"], [settings, '{"hooks":{},"hooks":{}}'],
    [settings, '{"hooks":{"SessionStart":[{}]}}'], [settings, '{"hooks":false}'],
    ["AGENTS.md", "A\0B\0"], ["scripts", null], ["AGENTS.md", null], [".claude/rules", null], ["scripts/handover.sh", null],
  ]) {
    const { dir, cwd, git, put, commit, run } = project(t);
    if (text === null) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      symlinkSync(join(dir, "outside"), join(cwd, name));
    } else put(name, text);
    commit();
    const result = run("--apply", ...name === "BOARD.md" ? [] : ["--onboard"]);
    assert.equal(result.status, 1, name);
    assert.ok(result.stderr.includes(name), result.stderr);
    assert.equal(git("status", "--porcelain"), "");
    assert.ok(!existsSync(join(dir, "outside")));
  }
});

test("a newer template replaces only intact files, a local edit or deletion stops every write", t => {
  const { dir, cwd, git, put, read, commit, run, ok, env } = project(t);
  ok("--apply", "--onboard");
  commit();
  const old = read(manifest);
  const next = join(dir, "release");
  for (const path of ["template", "scripts/install-board.py", "scripts/legacy-templates.json"]) {
    cpSync(resolve(path), join(next, path), { recursive: true });
  }
  writeFileSync(join(next, "template/BOARD.md"), template("BOARD.md") + "\nUpdate\n");
  const update = () => spawnSync("python3", ["-IB", join(next, "scripts/install-board.py"), "--apply"], { cwd, env, encoding: "utf8" });
  put("unrelated", "dirty");
  assert.match(update().stderr, /clean checkout/);
  assert.equal(read(manifest), old);
  commit();
  const result = update();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read("BOARD.md"), fill(template("BOARD.md")) + "\nUpdate\n");
  assert.notEqual(read(manifest), old);
  commit();
  put(rules, "custom\n");
  commit();
  assert.match(run("--apply").stderr, /@@ -/);
  assert.equal(git("status", "--porcelain"), "");
  rmSync(join(cwd, rules));
  commit();
  assert.equal(run("--apply").status, 1);
  assert.equal(git("status", "--porcelain"), "");
});

test("a late write failure restores existing files and removes all newly installed paths", t => {
  const { cwd, env, put, commit, git, read } = project(t);
  put("AGENTS.md", "Original");
  commit();
  const result = spawnSync("python3", ["-IB", "-c", [
    "import os, runpy, sys",
    "replace = os.replace",
    "def fail(src, dst):",
    "    if str(dst) == '.claude/settings.json': raise OSError('write failed')",
    "    replace(src, dst)",
    "os.replace = fail",
    "sys.argv = [sys.argv[1], '--onboard', '--apply']",
    "runpy.run_path(sys.argv[0], run_name='__main__')",
  ].join("\n"), installer], { env, cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /write failed/);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(read("AGENTS.md"), "Original");
  assert.deepEqual(readdirSync(cwd).sort(), [".git", "AGENTS.md"]);
});
