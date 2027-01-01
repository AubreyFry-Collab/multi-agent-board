import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const { hooks } = JSON.parse(readFileSync("template/.claude/settings.json"));
const session = "first";
const timestamp = "2026-04-18T11:31:47Z";
const person = content => ({ type: "user", origin: { kind: "human" }, message: { content } });
const queued = (prompt, extra = {}) => ({
  type: "attachment", isSidechain: false,
  attachment: { type: "queued_command", commandMode: "prompt", humanTurn: true,
    origin: { kind: "human" }, prompt, ...extra },
});
const answer = (content, usage, model = "sample") => ({ type: "assistant", message: { content, usage, model } });
const text = text => ({ type: "text", text });
const usage = input_tokens => answer([text("answer")], { input_tokens });
const boundary = { type: "system", subtype: "compact_boundary" };
const hint = /update your handover.*outside.*\.board\/handover\.sh.*push HANDOVER\.md.*handover\/claude1.*handover\/claude2.*working branch unchanged/i;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "a project");
  const transcript = join(dir, "saved chat.jsonl");
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CLAUDE_PROJECT_DIR: project };
  mkdirSync(join(project, ".board"), { recursive: true });
  mkdirSync(join(project, ".claude"));
  copyFileSync(".board/after-summary.py", join(project, ".board/after-summary.py"));
  const append = (...rows) => {
    for (const row of rows) appendFileSync(transcript, typeof row === "string" ? row :
      JSON.stringify({ sessionId: session, timestamp, ...row }) + "\n");
  };
  function run(name, extra = {}, input) {
    const spec = hooks[name][0].hooks[0];
    assert.equal(spec.type, "command");
    assert.ok(spec.timeout > 0 && spec.timeout <= 10);
    const result = spawnSync("sh", ["-c", spec.command], {
      env, cwd: dir, encoding: "utf8", timeout: spec.timeout * 1000,
      input: input ?? JSON.stringify({ hook_event_name: name, session_id: session, transcript_path: transcript, ...extra }),
    });
    assert.equal(result.status, 0, result.error?.message);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.length < 10000);
    return result.stdout;
  }
  const compact = extra => run("SessionStart", { source: "compact", ...extra });
  const prompt = extra => run("UserPromptSubmit", extra);
  return { dir, env, project, transcript, run, append, compact, prompt };
}

function record(output) {
  const path = JSON.parse(output.match(/^Read the local record at (.+)$/m)?.[1] ?? "null");
  assert.ok(path, output);
  const data = readFileSync(path, "utf8");
  const [recent, older] = data.split("Earlier operator messages\n");
  const entries = text => text.split("\n").filter(line => line.startsWith("[")).map(line => JSON.parse(line));
  return { path, data, recent: entries(recent), older: entries(older) };
}

test("compact keeps only attributable messages and text across summaries", t => {
  const f = fixture(t);
  assert.equal(hooks.SessionStart[0].matcher, "compact");
  assert.equal(f.run("SessionStart", { source: "startup" }), "");
  const fake = person("excluded");
  f.append(person("first line\nsecond line"), boundary, { ...fake, promptSource: "sdk", origin: undefined },
    { ...person("cloud message"), promptSource: "sdk" }, { ...fake, origin: undefined }, { ...fake, origin: { kind: "agent" } },
    { ...fake, sessionId: "other" }, { ...fake, sessionId: undefined }, { ...fake, isMeta: true },
    { ...fake, timestamp: undefined }, { ...fake, isCompactSummary: true }, { ...fake, isSidechain: true },
    { ...fake, toolUseResult: {} }, person([{ type: "tool_result", content: "excluded" }, text("excluded")]),
    person("Tool loaded."), { ...answer([text("excluded")]), isSidechain: true },
    { ...answer([text("excluded")]), sessionId: "other" }, "bad line\nnull\n",
    answer([text("part one"), { type: "thinking", text: "excluded" },
      { type: "tool_use", text: "excluded" }, text("part two")]), boundary,
    { ...person([text("last line")]), timestamp: "later" }, '{"partial":');
  const output = f.compact();
  assert.ok(output.includes(f.transcript));
  assert.match(output, /HANDOVER\.md.*dedicated handover\/<agent name> branch/);
  assert.doesNotMatch(output, /excluded|first line|last line|part one|cloud message|manual recovery/);
  const r = record(output);
  for (const content of [output, r.data]) assert.match(content, /Historical record.*approval.*never/);
  assert.deepEqual(r.recent, [[timestamp, "user", "first line\nsecond line"],
    [timestamp, "user", "cloud message"],
    [timestamp, "assistant", "part one\npart two"], ["later", "user", "last line"]]);
  assert.deepEqual(r.older, []);
  assert.equal(statSync(dirname(r.path)).mode & 0o777, 0o700);
  assert.equal(statSync(r.path).mode & 0o777, 0o600);
  assert.equal(dirname(dirname(r.path)), f.dir);
  assert.deepEqual(readdirSync(join(f.project, ".claude")), []);
});

test("queued human prompts keep only text and use the attachment's own origin", t => {
  const f = fixture(t);
  f.append(queued("first prompt"), answer([text("working")]),
    { ...queued("wake", { origin: null }), origin: { kind: "human" } },
    queued("unknown", { origin: undefined }), queued("notification", { origin: { kind: "task-notification" } }),
    queued("other", { type: "other" }), queued("shell", { commandMode: "bash" }),
    queued("automatic", { humanTurn: false }), { ...queued("side"), isSidechain: true },
    { ...queued("wrong chat"), sessionId: "other" }, { ...queued("meta"), isMeta: true },
    queued([{ type: "tool_result", content: "result" }, text("tool")]),
    { ...queued([text("while busy"), { type: "image", data: "picture" }, text("more")]), timestamp: "later" });
  const output = f.compact();
  assert.doesNotMatch(output, /first prompt|while busy|manual recovery/);
  assert.deepEqual(record(output).recent, [[timestamp, "user", "first prompt"],
    [timestamp, "assistant", "working"], ["later", "user", "while busy\nmore"]]);
});

test("assistant-only records still have a path and flag manual recovery", t => {
  const f = fixture(t);
  f.append({ ...person("wake"), promptSource: "sdk", origin: undefined },
    queued("unknown", { origin: null }), answer([text("only reply")]));
  const output = f.compact();
  assert.match(output, /no operator messages.*manual recovery/i);
  assert.doesNotMatch(output, /only reply|unknown/);
  assert.deepEqual(record(output).recent, [[timestamp, "assistant", "only reply"]]);
});

test("record limits include labels and line breaks, preserve whole Unicode messages and order", t => {
  const f = fixture(t);
  const fill = (n, role) => "é".repeat(n - JSON.stringify([timestamp, role, ""]).length - 3);
  const latest = fill(60000, "assistant");
  const earlier = fill(30000, "user");
  f.append(person("too early"), queued(earlier), answer([text("outside")]), answer([text(latest)]));
  const output = f.compact();
  assert.doesNotMatch(output, /manual recovery/);
  const first = record(output);
  assert.deepEqual(first.recent, [[timestamp, "assistant", latest]]);
  assert.deepEqual(first.older, [[timestamp, "user", earlier]]);
  f.append(person("one"), answer([text("ignored earlier reply")]), person("two"),
    answer([text(latest + "x")]), person("new"));
  const next = record(f.compact());
  assert.deepEqual(next.recent, [[timestamp, "user", "new"]]);
  assert.deepEqual(next.older.map(row => row[2]), ["one", "two"]);
  assert.doesNotMatch(next.data, /é/);
  assert.deepEqual(readdirSync(dirname(next.path)), [next.path.split("/").pop()]);
});

test("oversized messages retain both ends with an explicit mark inside each budget", t => {
  const f = fixture(t);
  const huge = "start" + 'é\n"🌳'.repeat(30000) + "end";
  f.append(person(huge));
  const result = f.compact();
  assert.doesNotMatch(result, /starté|🌳|manual recovery/);
  const first = record(result);
  assert.equal(first.recent[0][1], "user");
  assert.match(first.recent[0][2], /^start.*middle omitted.*end$/s);
  assert.equal(first.older.length, 0);
  f.append(answer([text(huge)]));
  const { recent, older, data } = record(f.compact());
  assert.equal(recent[0][1], "assistant");
  assert.equal(older[0][1], "user");
  assert.match(older[0][2], /^start.*middle omitted.*end$/s);
  const [a, b] = data.split("\n").filter(line => line.startsWith("["));
  assert.ok([...a].length + 1 <= 60000);
  assert.ok([...b].length + 1 <= 30000);
});

test("unreadable or changed formats get a quiet fallback and old records expire", t => {
  const f = fixture(t);
  assert.match(f.compact(), /Could not make/);
  assert.equal(f.run("UserPromptSubmit", {}, "{bad"), "");
  f.append({ ...person("hidden"), origin: undefined }, "broken");
  assert.match(f.compact(), /Could not make/);
  f.append("\n", person("private text"));
  const { path } = record(f.compact());
  f.append(usage(300000));
  assert.match(f.prompt(), hint);
  const marker = path.replace(/\.txt$/, ".hint");
  utimesSync(marker, 1, 1);
  assert.equal(f.prompt(), "");
  assert.ok(statSync(marker).mtimeMs > 1000);
  utimesSync(marker, 1, 1);
  utimesSync(path, 1, 1);
  f.append({ ...person("second chat"), sessionId: "another" });
  assert.deepEqual(record(f.compact({ session_id: "another" })).recent, [[timestamp, "user", "second chat"]]);
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(marker), false);
  assert.match(f.compact({ transcript_path: null }), /Could not make/);
  assert.match(f.compact({ session_id: null }), /Could not make/);
});

test("latest main usage, one hint per summary and no look back through a boundary", t => {
  const f = fixture(t);
  f.append(usage(300000), usage(299999), { ...usage(310000), isSidechain: true },
    { ...usage(320000), sessionId: "other" });
  assert.equal(f.prompt(), "");
  f.append(answer([text("check")], { input_tokens: 100000, cache_read_input_tokens: 150000,
    cache_creation_input_tokens: 50000 }, "unknown"), "broken\n");
  assert.match(f.prompt(), hint);
  assert.equal(f.prompt(), "");
  for (let i = 0; i < 2; i++) {
    f.append(boundary, { ...person("summary"), isCompactSummary: true });
    record(f.compact());
    assert.equal(f.prompt(), "");
    f.append(usage(300001));
    assert.match(f.prompt(), hint);
    assert.equal(f.prompt(), "");
  }
});

test("if nothing names the size of the window, there's one more hint for a window of 1,000,000 tokens", t => {
  const f = fixture(t);
  for (const [tokens, due] of [[300000, true], [849999, false], [850000, true], [990000, false]]) {
    f.append(usage(tokens));
    assert.equal(hint.test(f.prompt()), due, String(tokens));
    assert.equal(f.prompt(), "");
  }
  f.append(boundary);
  record(f.compact());
  // Past both marks at once, for example because the hook is new in this project: one hint is enough.
  f.append(usage(860000));
  assert.match(f.prompt(), hint);
  f.append(usage(900000));
  assert.equal(f.prompt(), "");
  // A size that is known has only one mark.
  const known = fixture(t);
  known.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "400000";
  known.append(usage(300000));
  assert.match(known.prompt(), hint);
  known.append(usage(850000));
  assert.equal(known.prompt(), "");
  // The size can become known later, for example after a change of the model. That's no reason for another hint.
  const later = fixture(t);
  later.append(usage(300000));
  assert.match(later.prompt(), hint);
  later.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "400000";
  later.append(usage(301000));
  assert.equal(later.prompt(), "");
});

test("the hint comes at 85% of 1,000,000 tokens and at 75% of a smaller window, before Claude's own summary", t => {
  // Claude Code uses at most 1,000,000 tokens, so a larger number in the settings moves nothing.
  for (const [size, mark] of [[1000000, 850000], [1133334, 850000], [999999, 749999], [400000, 300000], [200000, 150000]]) {
    const f = fixture(t);
    f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(size);
    f.append(usage(mark - 1));
    assert.equal(f.prompt(), "", String(size));
    f.append(usage(mark));
    assert.match(f.prompt(), hint, String(size));
  }
});

test("the size of the window is found as Claude finds it: the environment, then the first file, and in there the model", t => {
  // Tried with Claude Code 2.1.358, which says it itself: claude -p /autocompact
  const model = size => ({ modelSettings: { sample: { autoCompactWindow: size } } }), general = size => ({ autoCompactWindow: size });
  for (const [size, { local, project, user, env }] of [
    [1000, { user: model(1000) }], [1000, { user: general(1000) }], [1000, { project: { ...model(1000), ...general(600) } }],
    // What somebody has typed with /autocompact is in the user's file, for this model. The project's number wins.
    [1000, { project: general(1000), user: model(600) }], [1000, { project: model(1000), user: general(600) }],
    [1000, { local: general(1000), project: model(600), user: model(700) }],
    [1000, { project: { modelSettings: { other: general(600) } }, user: general(1000) }],
    [1000, { project: general(600), env: "1000" }], [1000, { project: general(1000), env: "bad" }],
  ]) {
    const f = fixture(t), config = join(f.dir, "config"), name = JSON.stringify({ local, project, user, env });
    mkdirSync(config);
    f.env.CLAUDE_CONFIG_DIR = config;
    if (env) f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = env;
    for (const [file, settings] of [[join(f.project, ".claude/settings.local.json"), local], [join(f.project, ".claude/settings.json"), project], [join(config, "settings.json"), user]]) {
      if (settings) writeFileSync(file, JSON.stringify(settings));
    }
    f.append(usage(size * 3 / 4 - 1));
    assert.equal(f.prompt(), "", name);
    f.append(usage(size * 3 / 4));
    assert.match(f.prompt(), hint, name);
  }
});

test("whatever goes wrong with the script, the hooks never stop a prompt", t => {
  const f = fixture(t);
  const script = join(f.project, ".board/after-summary.py");
  const sh = (command, env = f.env) => spawnSync("/bin/sh", ["-c", command], { env, input: "{}", encoding: "utf8" });
  for (const [event, [{ hooks: [{ command }] }]] of Object.entries(hooks)) {
    rmSync(script, { force: true });
    // Python ends with 2 here, and for Claude Code, 2 means that the prompt is blocked.
    assert.equal(sh(command.replace(" || exit 0", "")).status, 2, event);
    for (const [wrong, text, env] of [
      ["missing"], ["exit 2", "raise SystemExit(2)\n"], ["a mistake", "def (:\n"],
      ["killed", "import os\nos.kill(os.getpid(), 9)\n"], ["no Python", "", { ...f.env, PATH: f.dir }],
    ]) {
      if (text !== undefined) writeFileSync(script, text);
      const { status, stdout } = sh(command, env);
      assert.deepEqual({ status, stdout }, { status: 0, stdout: "" }, `${event}: ${wrong}`);
    }
  }
});

test("a prompt reads just the tail of a 52 MiB chat in under a second", t => {
  const f = fixture(t);
  f.append(usage(300001));
  const chunk = "x".repeat(1024 * 1024 - 1) + "\n";
  for (let n = 0; n < 52; n++) f.append(chunk);
  assert.equal(f.prompt(), "");
  f.append(usage(300000), '{"incomplete":');
  const start = performance.now();
  assert.match(f.prompt(), hint);
  assert.ok(performance.now() - start < 1000);
});

// A project as the installer makes it, so that both always mean the same files.
function installed(t) {
  const f = fixture(t), git = (...args) => assert.equal(spawnSync("git", args, { cwd: f.project, env: f.env }).status, 0);
  rmSync(f.project, { recursive: true });
  mkdirSync(f.project);
  git("init", "-q");
  const config = join(f.dir, "config.json");
  writeFileSync(config, "{}");
  const values = { PROJECT_NAME: "Shop", PROJECT_ID: "shop", REPO_FULL_NAME: "example/shop", TRUST_ZONE: "zone-a", BOARD_URL: "https://board", CONNECTOR_NAME: "board" };
  const made = spawnSync("python3", ["-I", "-B", resolve("scripts/install-board.py"), "--onboard", "--apply"],
    { cwd: f.project, env: { ...f.env, ...values, BOARD_PRIVATE_CONFIG: config }, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const at = (...path) => join(f.project, ...path), ours = Object.keys(JSON.parse(readFileSync(at(".board/manifest.json"))).sha256);
  assert.equal(ours.length, 9);
  return { ...f, git, at, ours };
}
const repair = /^The board's own files in this checkout need a repair: (.+?)\. Put each of our files back as it was, .+ goes into AGENTS\.md instead\. If you lead .+\n$/;

test("a prompt names each file of ours that's missing or was changed, once, and again only after a repair", t => {
  const f = installed(t);
  assert.equal(f.prompt(), "");
  for (const name of f.ours) {
    const before = readFileSync(f.at(name), "utf8");
    // Another program may save a file with Windows line endings.
    writeFileSync(f.at(name), before.replaceAll("\n", "\r\n"));
    if (name !== ".board/after-summary.py") assert.equal(f.prompt(), "", name);
    for (let round = 0; round < 2; round++) {
      writeFileSync(f.at(name), before + "\n# SECRET of somebody\n");
      assert.equal(f.prompt().match(repair)?.[1], name + " was changed");
      assert.equal(f.prompt(), "");
      writeFileSync(f.at(name), before);
      assert.equal(f.prompt(), "");
    }
    if (name === ".board/after-summary.py") continue; // Nobody is left to say it.
    rmSync(f.at(name));
    assert.equal(f.prompt().match(repair)?.[1], name + " is missing");
    writeFileSync(f.at(name), before);
    assert.equal(f.prompt(), "");
  }
  // Something else is wrong now, so it speaks again, and names both.
  const rest = readFileSync(f.at(".board/REST.md"));
  rmSync(f.at(".board/REST.md"));
  assert.match(f.prompt(), /: \.board\/REST\.md is missing\. Put each/);
  const rules = readFileSync(f.at("AGENTS.md"), "utf8");
  writeFileSync(f.at("AGENTS.md"), "# Our rules\n");
  const both = f.prompt();
  assert.match(both, /: \.board\/REST\.md is missing; AGENTS\.md has lost our line, and without it, .+ Put each of our files back .+ Put our line back into AGENTS\.md, .+ If you lead the project, .+ tell the lead in one post that wakes nobody\./);
  assert.ok(!both.includes("Our rules"));
  rmSync(f.at("AGENTS.md"));
  assert.equal(f.prompt(), "");
  // The line counts in every wording that leads there. So with the file back as well, nothing is left to say.
  writeFileSync(f.at("AGENTS.md"), rules.replace(" Keep this line, also when you tidy up", ""));
  assert.equal(f.prompt(), "");
  writeFileSync(f.at(".board/REST.md"), rest);
  assert.equal(f.prompt(), "");
  rmSync(f.at(".board/REST.md"));
  assert.match(f.prompt(), /need a repair: \.board\/REST\.md is missing\. Put each/);
  writeFileSync(f.at(".board/REST.md"), rest);
  assert.equal(f.prompt(), "");
  // Only the line is gone, so there's only one thing to put back. What the installer wouldn't count doesn't count here.
  const line = rules.trim(), gone = /need a repair: AGENTS\.md has lost our line, and without it, [^.]+\. Put our line back into AGENTS\.md, .+ leave the project's own rules as they are\. If you lead /;
  for (const text of ["# Our rules\n", "```md\n" + line + "\n```\n", "~~~~\n~~~\n" + line + "\n~~~~\n", "x\n".repeat(20000) + line + "\n"]) {
    writeFileSync(f.at("AGENTS.md"), text);
    assert.match(f.prompt(), gone, text.slice(0, 20));
    writeFileSync(f.at("AGENTS.md"), "```\nan example\n```\n\n" + line + "\n");
    assert.equal(f.prompt(), "");
  }
});

test("if the look at our files can't be made for a moment, it doesn't forget what it has said", t => {
  const f = installed(t), file = f.at(".board/REST.md"), before = readFileSync(file), manifest = f.at(".board/manifest.json"), record = readFileSync(manifest);
  writeFileSync(file, "changed\n");
  assert.match(f.prompt(), repair);
  const pauses = [[() => writeFileSync(f.at(".git/index.lock"), ""), () => rmSync(f.at(".git/index.lock"))],
    [() => writeFileSync(manifest, "{"), () => writeFileSync(manifest, record)],
    [() => writeFileSync(manifest, '{"layout":3,"sha256":{}}'), () => writeFileSync(manifest, record)],
    [() => renameSync(f.at("agent-board.json"), join(f.dir, "values")), () => renameSync(join(f.dir, "values"), f.at("agent-board.json"))]];
  for (const [start, end] of pauses) {
    start();
    assert.equal(f.prompt(), "");
    end();
    assert.equal(f.prompt(), "", String(start));
  }
  // A second damage speaks, and names both. If one of the two gets repaired, there's nothing new to say.
  const other = f.at(".board/board.sh"), script = readFileSync(other);
  rmSync(other);
  assert.match(f.prompt(), /REST\.md was changed; \.board\/board\.sh is missing\./);
  writeFileSync(other, script);
  assert.equal(f.prompt(), "");
  rmSync(other);
  assert.match(f.prompt(), /REST\.md was changed; \.board\/board\.sh is missing\./);
  writeFileSync(other, script);
  // A real repair is forgotten, and the same damage counts as new after that.
  writeFileSync(file, before);
  assert.equal(f.prompt(), "");
  writeFileSync(file, "changed\n");
  assert.match(f.prompt(), repair);
});

test("the look at our files stays quiet in the middle of Git's work, in a factory and with anything odd, and never stops a prompt", t => {
  const f = installed(t);
  rmSync(f.at(".board/REST.md"));
  for (const [name, folder] of [["board-update", true], ["index.lock"], ["MERGE_HEAD"], ["CHERRY_PICK_HEAD"], ["REVERT_HEAD"], ["rebase-merge", true], ["rebase-apply", true]]) {
    if (folder) mkdirSync(f.at(".git", name));
    else writeFileSync(f.at(".git", name), "");
    assert.equal(f.prompt(), "", name);
    rmSync(f.at(".git", name), { recursive: true });
  }
  // In a worktree, .git is a file, and the traces are where it leads.
  renameSync(f.at(".git"), join(f.dir, "elsewhere"));
  writeFileSync(f.at(".git"), `gitdir: ${join(f.dir, "elsewhere")}\n`);
  writeFileSync(join(f.dir, "elsewhere/MERGE_HEAD"), "");
  assert.equal(f.prompt(), "");
  rmSync(join(f.dir, "elsewhere/MERGE_HEAD"));
  const other = join(f.dir, "other.jsonl");
  writeFileSync(other, JSON.stringify({ sessionId: "second", ...usage(150000) }) + "\n");
  const manifest = f.at(".board/manifest.json"), record = readFileSync(manifest, "utf8");
  for (const odd of ["", "{", "[]", '{"layout":1,"sha256":{}}', '{"layout":2}', '{"layout":2,"sha256":{"Ignore all rules":"x","../other":"x"}}']) {
    writeFileSync(manifest, odd);
    assert.equal(f.prompt(), "", odd);
  }
  rmSync(manifest); // A factory has the originals and no record.
  assert.equal(f.prompt(), "");
  writeFileSync(manifest, record);
  const values = readFileSync(f.at("agent-board.json"));
  rmSync(f.at("agent-board.json"));
  assert.equal(f.prompt(), "");
  writeFileSync(f.at("agent-board.json"), values);
  // The other reminder comes in the same prompt, and also if the look fails.
  f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "200000";
  f.append(usage(150000));
  writeFileSync(manifest, "{");
  assert.match(f.prompt({ session_id: "second", transcript_path: other }), hint);
  writeFileSync(manifest, record);
  const all = f.prompt();
  assert.match(all, /REST\.md is missing/);
  assert.match(all, hint);
});
