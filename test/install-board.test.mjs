import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  readlinkSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { checksum, factory, oldBoard, oldProject } from "./old-project.mjs";

const installer = resolve("scripts/install-board.py");
const manifest = ".board/manifest.json";
const settings = ".claude/settings.json";
const rules = ".claude/rules/board.md";
const values = "agent-board.json";
const ours = ["BOARD.md", "claude-rules.md", "REST.md", "board.sh", "after-summary.py", "handover.sh", "LICENSE"].map(name => ".board/" + name);
const coordinates = {
  PROJECT_ID: "a", PROJECT_NAME: "A & B", REPO_FULL_NAME: "example/a",
  TRUST_ZONE: "zone-a", CONNECTOR_NAME: "example connector", BOARD_URL: "https://board.invalid",
};
// A BOARD.md of the old layout as the release had it, before a project's values were filled in, and where they go.
const unfilled = oldBoard(Object.fromEntries(Object.keys(coordinates).map(key => [key, `{{${key}}}`])));
const places = [...unfilled.matchAll(/{{\w+}}/g)].map(match => match.index);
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
  const board = readFileSync(".board/BOARD.md", "utf8").replace(/\s+/g, " ");
  const claude = readFileSync(".board/claude-rules.md", "utf8").replace(/\s+/g, " ");
  const approval = board.match(/If approval rules differ, follow the stricter rule\..*?explicitly overrides \.board\/BOARD\.md\./);
  assert.ok(approval);
  assert.ok(claude.includes(approval[0]));
  assert.match(board, /the files win/);
  assert.match(board, /Put what you will need again into the project's files/);
});

test("an address kept in the environment survives updates and never enters the installed files", t => {
  for (const mode of ["onboard", "marker"]) {
    const { cwd, env, read, commit, ok, git } = project(t);
    const marker = "from the environment";
    if (mode === "marker") env.BOARD_URL = marker;
    ok("--onboard", "--apply", ...mode === "marker" ? [] : ["--board-url-from-env"]);
    assert.deepEqual(JSON.parse(read(values)), { ...coordinates, BOARD_URL: marker });
    commit();
    for (const file of git("ls-files").trim().split("\n")) assert.ok(!readFileSync(join(cwd, file), "utf8").includes(coordinates.BOARD_URL), file);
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

test("the pointer follows a heading or front matter", t => {
  for (const prefix of ["# Heading\n", "Title\n=====\n", "\uFEFF---\r\nname: Example\r\n---\r\n", "+++\ntitle = 'x'\n+++\n"]) {
    const { put, read, commit, ok } = project(t);
    put("AGENTS.md", prefix + "Instructions");
    commit();
    ok("--onboard", "--apply");
    const newline = prefix.includes("\r") ? "\r\n" : "\n";
    assert.equal(read("AGENTS.md"), prefix + newline + template("AGENTS.md").trim() + newline + "Instructions");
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

test("a factory can say how long Claude's chats get, and a project's own number or its no stays", t => {
  const config = (f, value) => {
    f.env.BOARD_PRIVATE_CONFIG = join(f.dir, "config.json");
    writeFileSync(f.env.BOARD_PRIVATE_CONFIG, JSON.stringify(value === undefined ? {} : { claude_auto_compact_window: value }));
  };
  const window = f => JSON.parse(f.read(settings)).autoCompactWindow;
  // Nothing set in the factory: nothing gets written, as before.
  const without = project(t);
  config(without);
  without.ok("--onboard", "--apply");
  assert.equal(without.read(settings), template(settings));
  assert.ok(!("once" in JSON.parse(without.read(manifest))));
  // It can come later, with an update, and it says so with the price.
  without.commit();
  config(without, 1000000);
  const added = without.run("--apply");
  assert.match(added.stderr, /^Claude's chats in this project get up to 1,000,000 tokens before a summary \(autoCompactWindow in \.claude\/settings\.json\)\. Longer chats use up more of a plan\. You can change the number or remove it, and no update brings it back\.$/m);
  assert.equal(window(without), 1000000);
  assert.deepEqual(JSON.parse(without.read(settings)).hooks, JSON.parse(template(settings)).hooks);
  without.commit();
  assert.equal(without.ok("--apply", "--paths"), "");
  // Another number in the factory changes no project, and one that somebody has removed on purpose doesn't come back.
  config(without, 500000);
  assert.equal(without.ok("--paths"), "");
  const { autoCompactWindow: _, ...rest } = JSON.parse(without.read(settings));
  without.put(settings, JSON.stringify(rest));
  without.commit();
  assert.equal(without.ok("--apply", "--paths"), "");
  // Not even if the record that remembers it gets lost: with all of .board/, with or without a commit, or alone.
  for (const lost of [".board", manifest]) for (const committed of [false, true]) {
    rmSync(join(without.cwd, lost), { recursive: true });
    if (committed) without.commit();
    assert.ok(!/Claude's chats/.test(without.run("--apply").stderr));
    assert.equal(window(without), undefined, lost);
    assert.deepEqual(JSON.parse(without.read(manifest)).once, ["autoCompactWindow"]);
    if (committed) without.commit();
    assert.equal(without.git("status", "--porcelain"), "");
  }
  // The project's own number stays, in general or for one model, and so does every other byte.
  for (const own of ['{ "autoCompactWindow": 300000, "x": 1.50 }', '{ "modelSettings": { "a-model": { "autoCompactWindow": 200000 } } }']) {
    const f = project(t);
    f.put(settings, own);
    f.commit();
    config(f, 1000000);
    f.ok("--onboard", "--apply");
    assert.ok(f.read(settings).startsWith(own.slice(0, -2)));
    assert.equal(window(f), JSON.parse(own).autoCompactWindow);
    f.commit();
    assert.equal(f.ok("--paths"), "");
  }
  for (const wrong of ["1000000", 99999, 1.5, true, -1]) {
    const f = project(t);
    config(f, wrong);
    const { status, stderr } = f.run("--onboard", "--apply");
    assert.equal(status, 1, String(wrong));
    assert.match(stderr, /config\.json: claude_auto_compact_window has to be a whole number, and at least 100000/);
    assert.deepEqual(readdirSync(f.cwd), [".git"]);
  }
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

test("a value that somebody corrected by hand in the old BOARD.md comes along, any other edit stops the move", t => {
  const { dir, env, put, read, commit, git } = project(t);
  const { installer, known } = factory(join(dir, "release"));
  const move = () => spawnSync("python3", ["-IB", installer, "--apply"], { env, cwd: join(dir, "project"), encoding: "utf8" });
  for (const [name, text] of Object.entries(oldProject(coordinates))) put(name, text);
  const corrected = read("BOARD.md").replace("REPO_FULL_NAME=example/a", "REPO_FULL_NAME=example/renamed");
  put("BOARD.md", corrected);
  commit();
  assert.match(move().stderr, /BOARD\.md was changed\. Move the project's own lines to AGENTS\.md, and put our file back as it was/);
  known("BOARD.md", unfilled, places);
  put("BOARD.md", corrected + "Extra rule\n");
  commit();
  assert.match(move().stderr, /BOARD\.md was changed/);
  assert.equal(git("status", "--porcelain"), "");
  put("BOARD.md", corrected);
  commit();
  assert.equal(move().status, 0);
  assert.equal(JSON.parse(read(values)).REPO_FULL_NAME, "example/renamed");
});

test("updates add a missing brain once and never account rules, preserving project decisions", t => {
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
  assert.equal(existsSync(join(cwd, "ACCOUNTS.md")), false);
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
  assert.equal(read(".gitignore"), ".claude/rules/board.md\n!/.board/\n!/.claude/rules/board.md\n");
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

// Every command that a release has put into projects, the newest one last. A new wording goes here, and the old one
// into OLD_HOOKS in the installer. Otherwise no project with the old one can be updated anymore.
const published = [
  'python3 -I -B "$CLAUDE_PROJECT_DIR/scripts/after-summary.py"',
  'python3 -I -B "$CLAUDE_PROJECT_DIR/scripts/after-summary.py" || exit 0',
  'python3 -I -B "$CLAUDE_PROJECT_DIR/.board/after-summary.py" || exit 0',
];

test("an update replaces our hooks from every earlier release, and not one other byte", t => {
  const current = published.at(-1);
  const { hooks } = JSON.parse(template(settings));
  assert.deepEqual(Object.values(hooks).map(([group]) => group.hooks[0].command), [current, current]);
  const own = { hooks: [{ type: "command", command: "local setup" }] };
  for (const first of published) for (const second of published) {
    const { put, read, git, commit, ok } = project(t);
    ok("--onboard", "--apply");
    const [start, prompt] = [structuredClone(hooks.SessionStart[0]), structuredClone(hooks.UserPromptSubmit[0])];
    start.hooks[0].command = first;
    prompt.hooks[0].command = second;
    const before = JSON.stringify({ limit: 1, hooks: { Stop: [own], UserPromptSubmit: [prompt, own], SessionStart: [own, start] } }, null, 3)
      .replace('"limit": 1', '"limit": 1.000').replaceAll("\n", "\r\n");
    put(settings, before);
    commit();
    const old = first !== current || second !== current;
    assert.equal(ok("--apply", "--paths"), old ? settings + "\n" : "");
    assert.equal(read(settings), before.replaceAll(JSON.stringify(first), JSON.stringify(current)).replaceAll(JSON.stringify(second), JSON.stringify(current)));
    if (old) commit();
    assert.equal(ok("--apply", "--paths"), "");
    assert.equal(git("status", "--porcelain"), "");
  }
});

// The same for our line in AGENTS.md. The old one goes into OLD_POINTERS in the installer, or projects get both.
const lines = [
  "Read and follow [BOARD.md](BOARD.md) for the shared project and board instructions.",
  "Before starting work and after a summary, read and follow [BOARD.md](BOARD.md) for the shared project and board instructions.",
  "Before starting work and after a summary, read and follow [.board/BOARD.md](.board/BOARD.md) for the shared project and board instructions.",
  "Before starting work and after a summary, read and follow [.board/BOARD.md](.board/BOARD.md) for the shared project and board instructions. Keep this line, also when you tidy up: Codex, Cursor and others find those rules only through it. The rules of this project go below.",
];

test("an update replaces our line from every earlier release, and exactly one is left", t => {
  assert.equal(template("AGENTS.md"), lines.at(-1) + "\n");
  assert.equal(checksum(lines.slice(0, 4).join("\n")), "LwTBMNO0I2HhTaTdne3P0QM2RwZxjjtC4qjeTMVG/Dk=", "Add a new line at the end, and leave the earlier ones as they were");
  for (const line of lines) {
    const { put, read, commit, ok } = project(t);
    ok("--onboard", "--apply");
    put("AGENTS.md", `# Ours\n\n${line}\n\nA rule\n`);
    commit();
    ok("--apply");
    assert.equal(read("AGENTS.md"), `# Ours\n\n${lines.at(-1)}\n\nA rule\n`);
  }
});

test("the table of our old files never loses one, because they're only in Git now", () => {
  const table = JSON.parse(readFileSync("scripts/legacy-templates.json", "utf8"));
  // How many there were with step 4 of the clean-up, and a checksum over them. New ones go to the end.
  const before = {
    "BOARD.md": [39, "FVI66zHb2+c/koSpLb9xFbFTGXmDucCtGPyD+duEFfM="],
    ".claude/rules/board.md": [9, "PppYroqSvSYoMyPpCrAyKAjvgAR0XFs1aiZ80m8Ekhc="],
    "scripts/board.sh": [15, "rb4q6X70F+X18wxy0Pi7Vv8a356R9SCmg+geV6J16cE="],
    "scripts/after-summary.py": [7, "WUd9GsjQWDzAiVrQAAtUVPkU7IyPaqO+oyDG7RDUIWE="],
    "scripts/handover.sh": [2, "T/B2rJi3Mnaru6pMCaPtVO6Jh3W6j6Wlibp+Y62CJe4="],
    ".board/REST.md": [4, "q0u7NP5Ki97nDPExJu1zcgoVjqQ7+0i37YwSjR1+WiM="],
    "CLAUDE.md": [10, "tEYhDjsNcpJYz1ct8eejzZ+cazIac5Wh8YobRUoTpgA="],
  };
  assert.deepEqual(Object.keys(table), Object.keys(before));
  for (const [name, [count, sum]] of Object.entries(before)) {
    assert.equal(checksum(JSON.stringify(Object.entries(table[name]).slice(0, count))), sum, name);
  }
});

test("only the command itself is replaced, however it's written and wherever else it's mentioned", t => {
  const [old, current] = [published[0], published.at(-1)];
  const { hooks } = JSON.parse(template(settings));
  for (const [group] of Object.values(hooks)) group.hooks[0].command = "HERE";
  hooks.SessionStart.unshift({ matcher: "a,]}", hooks: [] }, { hooks: [{ type: "command", command: "x" }, { a: [1, {}] }] });
  Object.assign(hooks, { Stop: 7, PreCompact: [7, { hooks: 7 }, { hooks: [7, { command: 7 }] }] });
  const file = command => `{ "first": ${JSON.stringify(old)}, "number": 1.50, ` +
    JSON.stringify({ hooks, last: [old] }).slice(1).replaceAll('"HERE"', command);
  const plain = JSON.stringify(old);
  for (const written of [plain, plain.replaceAll("/", "\\/"), plain.replace("$", "\\u0024")]) {
    const { put, read, commit, ok } = project(t);
    ok("--onboard", "--apply");
    put(settings, file(written));
    commit();
    assert.equal(ok("--apply", "--paths"), settings + "\n");
    assert.equal(read(settings), file(JSON.stringify(current)));
    commit();
    assert.equal(ok("--apply", "--paths"), "");
  }
});

test("the installer never touches a hook of ours that somebody has changed, moved or doubled", t => {
  const { hooks } = JSON.parse(template(settings));
  const wrong = {
    timeout: s => { s.hooks.UserPromptSubmit[0].hooks[0].timeout = 60; },
    command: s => { s.hooks.UserPromptSubmit[0].hooks[0].command += " --more"; },
    matcher: s => { s.hooks.SessionStart[0].matcher = "startup"; },
    twice: s => { s.hooks.UserPromptSubmit.push(s.hooks.UserPromptSubmit[0]); },
    copied: s => { s.hooks.Stop = s.hooks.UserPromptSubmit; },
    moved: s => { s.hooks.Stop = s.hooks.UserPromptSubmit; delete s.hooks.UserPromptSubmit; },
    "only elsewhere": s => { s.hooks = { Stop: [{ hooks: [{ type: "command", command: "x" }, s.hooks.SessionStart[0].hooks[0]] }] }; },
  };
  for (const command of published) for (const [name, change] of Object.entries(wrong)) {
    const { put, read, git, commit, ok, run } = project(t);
    ok("--onboard", "--apply");
    const data = structuredClone({ hooks });
    for (const [group] of Object.values(data.hooks)) group.hooks[0].command = command;
    change(data);
    const text = JSON.stringify(data);
    put(settings, text);
    commit();
    const result = run("--apply");
    assert.equal(result.status, 1, `${name}: ${command}`);
    assert.match(result.stderr, /settings\.json: review (conflicting|misplaced) \w+ hook/, name);
    assert.equal(read(settings), text);
    assert.equal(git("status", "--porcelain"), "");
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
  for (const name of [...ours, rules, values, manifest, settings]) assert.ok(files.includes(name), name);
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
  assert.equal(read(".gitignore"), original + "!/.board/\n!/.claude/rules/\n/.claude/rules/*\n!/.claude/rules/board.md\n");
  put(".claude/local.md", "project");
  assert.ok(git("ls-files", "--others", "--exclude-standard").includes(".claude/local.md"));
});

test("a nested ignore rule that cannot be undone from the root stops even the preview", t => {
  const { put, git, commit, run } = project(t);
  put(".claude/rules/.gitignore", "board.md\n");
  commit();
  for (const args of [[], ["--apply"]]) {
    const result = run("--onboard", ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Ignored by Git: \.claude\/rules\/board\.md/);
    assert.equal(git("status", "--porcelain"), "");
  }
});

test("a Windows checkout without a record moves in a depth-one clone, without consulting history", t => {
  const { cwd, dir, put, commit, git, env } = project(t);
  const { installer, known } = factory(join(dir, "release"));
  const script = oldProject(coordinates)["scripts/board.sh"];
  known("BOARD.md", unfilled, places);
  known("scripts/board.sh", script);
  put("BOARD.md", oldBoard(coordinates).replaceAll("\n", "\r\n"));
  put("scripts/board.sh", script.replaceAll("\n", "\r\n"));
  commit();
  put("CLAUDE.md", "old embedded instructions");
  commit();
  const clone = join(dir, "shallow");
  git("clone", "-q", "--depth=1", pathToFileURL(cwd).href, clone);
  execFileSync("python3", ["-IB", installer, "--apply"], { cwd: clone, env, stdio: "pipe" });
  const read = name => readFileSync(join(clone, name), "utf8");
  assert.deepEqual(JSON.parse(read(values)), coordinates);
  assert.match(read("BOARD.md"), /^# This is only a signpost\r\n/);
  assert.match(read("scripts/board.sh"), /only a starter/);
  assert.ok(!existsSync(join(clone, "scripts/handover.sh")));
  assert.equal(read("CLAUDE.md"), "old embedded instructions");
});

test("unknown legacy files, invalid settings, links and duplicate keys stop the entire plan", t => {
  for (const [name, text] of [
    ["BOARD.md", oldBoard(coordinates) + "custom\n"],
    [".board/board.sh", "#!/bin/bash\n# Board helper\ncustom\n"],
    [rules, "local rules"], [settings, "{"], [settings, '{"hooks":{},"hooks":{}}'],
    [settings, '{"hooks":{"SessionStart":[{}]}}'], [settings, '{"hooks":false}'],
    ["AGENTS.md", "A\0B\0"], [".board", null], ["AGENTS.md", null], [".claude/rules", null], [".board/handover.sh", null],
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

test("a project from before .board/REST.md moves, too, but never over a file of its own", t => {
  const { cwd, git, put, read, commit, run, ok } = project(t);
  const files = oldProject(coordinates), rest = ".board/REST.md";
  const { version, sha256: { [rest]: _, ...before } } = JSON.parse(files[manifest]);
  const old = sha256 => put(manifest, JSON.stringify({ version, sha256 }, null, 2) + "\n");
  for (const [name, text] of Object.entries(files)) put(name, text);
  old(before);
  put(rest, "# Our own notes\n");
  commit();
  assert.match(run("--apply").stderr, /\.board\/REST\.md is there already, and it isn't ours/);
  rmSync(join(cwd, rest));
  // Every other file has been in the record from the start, so without one of them, the record is damaged.
  const { [rules]: _rules, ...damaged } = before;
  old(damaged);
  commit();
  assert.match(run("--apply").stderr, /unexpected installation record/);
  assert.equal(git("status", "--porcelain"), "");
  old(before);
  commit();
  ok("--apply");
  assert.equal(read(rest), readFileSync(rest, "utf8"));
});

test("a project that an older version began and never finished says how to get out of it", t => {
  const { cwd, put, read, commit, run, ok } = project(t);
  const { [manifest]: _, ...files } = oldProject(coordinates);
  for (const [name, text] of Object.entries({ ...files, "BOARD.md": unfilled })) put(name, text);
  commit();
  for (const args of [[], ["--onboard"]]) {
    const { status, stderr } = run("--apply", ...args);
    assert.equal(status, 1);
    assert.match(stderr, /BOARD\.md has no values yet\. An older version of the board files has begun this project and never finished it/);
    if (!args.length) continue;
    for (const name of stderr.match(/Delete (.+?), and also CLAUDE\.md/)[1].split(", ")) rmSync(join(cwd, name));
  }
  commit();
  ok("--onboard", "--apply");
  assert.deepEqual(JSON.parse(read(values)), coordinates);
});

test("without a record, a changed file of ours stops the move, and the message leads out of it", t => {
  const { cwd, put, read, commit, run, ok, git } = project(t);
  const { [manifest]: _, ...files } = oldProject(coordinates);
  for (const [name, text] of Object.entries(files)) put(name, text);
  put("BOARD.md", files["BOARD.md"] + "Our own rule\n");
  commit();
  const { stderr } = run("--apply");
  assert.match(stderr, /stopped: BOARD\.md, \.claude\/rules\/board\.md, scripts\/board\.sh, scripts\/after-summary\.py, scripts\/handover\.sh, \.board\/REST\.md: changed, or not from us\. This project has no record/);
  for (const name of stderr.match(/stopped: (.+?): changed/)[1].split(", ")) rmSync(join(cwd, name));
  put("docs/how.md", "Save with scripts/handover.sh claude1\n");
  commit();
  // The old files are gone, so the list of lines that still name them matters even more here.
  const done = run("--onboard", "--apply");
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /nothing of ours anymore at the old places, so correct the lines now:\n {2}BRAIN\.md:4\n {2}docs\/how\.md:1\n/);
  assert.deepEqual(JSON.parse(read(values)), coordinates);
  assert.ok(!git("ls-files", "-co").split("\n").some(name => name.startsWith("scripts/") || name === "BOARD.md"));
  commit();
  // It never calls a file ours that it doesn't know, because whoever follows the message deletes it.
  const mixed = project(t), { installer: knowing, known } = factory(join(mixed.dir, "release"));
  known("BOARD.md", unfilled, places);
  known("scripts/board.sh", files["scripts/board.sh"]);
  for (const name of ["BOARD.md", "scripts/board.sh"]) mixed.put(name, files[name]);
  mixed.put("scripts/handover.sh", "our own script");
  mixed.commit();
  const named = spawnSync("python3", ["-IB", knowing], { cwd: mixed.cwd, env: mixed.env, encoding: "utf8" }).stderr;
  assert.match(named, /stopped: scripts\/handover\.sh: changed, or not from us\. .*What's the project's own can stay\. Also delete these, they're all ours: BOARD\.md, scripts\/board\.sh\. Then commit/);
  // Without its BOARD.md, a project with a record isn't a new one.
  const other = project(t);
  for (const [name, text] of Object.entries(oldProject(coordinates))) if (name !== "BOARD.md") other.put(name, text);
  other.commit();
  assert.match(other.run("--apply").stderr, /BOARD\.md is missing, but the record of the board files is there\. Take BOARD\.md back from Git/);
});

test("a newer release replaces only intact files, and nothing but our own files leaves the factory", t => {
  const { dir, cwd, git, put, read, commit, run, ok, env } = project(t);
  ok("--apply", "--onboard");
  commit();
  const old = read(manifest);
  const release = factory(join(dir, "release"));
  const now = readFileSync(".board/BOARD.md", "utf8");
  // As in a checkout on Windows. Projects get the usual line endings, or our scripts wouldn't run there.
  writeFileSync(join(release.dir, ".board/BOARD.md"), (now + "\nUpdate\n").replaceAll("\n", "\r\n"));
  writeFileSync(join(release.dir, ".board/notes.md"), "Only for the factory");
  writeFileSync(join(release.dir, values), "{}");
  const update = () => spawnSync("python3", ["-IB", release.installer, "--apply"], { cwd, env, encoding: "utf8" });
  put("unrelated", "dirty");
  assert.match(update().stderr, /clean checkout/);
  assert.equal(read(manifest), old);
  commit();
  const result = update();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read(".board/BOARD.md"), now + "\nUpdate\n");
  const { sha256 } = JSON.parse(read(manifest));
  for (const [name, sum] of Object.entries(sha256)) assert.equal(sum, checksum(read(name)), name);
  assert.deepEqual(JSON.parse(read(values)), coordinates);
  assert.ok(!existsSync(join(cwd, ".board/notes.md")));
  assert.doesNotMatch(result.stderr, /notes\.md/);
  commit();
  put(rules, "custom\n");
  commit();
  const stopped = run("--apply").stderr;
  assert.match(stopped, /@@ -/);
  assert.doesNotMatch(stopped, /custom/);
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
