import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
const hint = /update your handover.*outside.*scripts\/handover\.sh.*push HANDOVER\.md.*handover\/claude1.*handover\/claude2.*working branch unchanged/i;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "a project");
  const transcript = join(dir, "saved chat.jsonl");
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CLAUDE_PROJECT_DIR: project };
  mkdirSync(join(project, "scripts"), { recursive: true });
  mkdirSync(join(project, ".claude"));
  copyFileSync("template/scripts/after-summary.py", join(project, "scripts/after-summary.py"));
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
  for (const [tokens, due] of [[300000, true], [749999, false], [750000, true], [990000, false]]) {
    f.append(usage(tokens));
    assert.equal(hint.test(f.prompt()), due, String(tokens));
    assert.equal(f.prompt(), "");
  }
  f.append(boundary);
  record(f.compact());
  // Past both marks at once, for example because the hook is new in this project: one hint is enough.
  f.append(usage(800000));
  assert.match(f.prompt(), hint);
  f.append(usage(900000));
  assert.equal(f.prompt(), "");
  // A size that is known has only one mark.
  const known = fixture(t);
  known.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "400000";
  known.append(usage(300000));
  assert.match(known.prompt(), hint);
  known.append(usage(750000));
  assert.equal(known.prompt(), "");
  // The size can become known later, for example after a change of the model. That's no reason for another hint.
  const later = fixture(t);
  later.append(usage(300000));
  assert.match(later.prompt(), hint);
  later.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "400000";
  later.append(usage(301000));
  assert.equal(later.prompt(), "");
});

test("window priority is environment, model, general, default", t => {
  const f = fixture(t);
  const user = join(f.dir, "config");
  mkdirSync(user);
  f.env.CLAUDE_CONFIG_DIR = user;
  writeFileSync(join(user, "settings.json"), JSON.stringify({
    modelSettings: { sample: { autoCompactWindow: 1000 } }, autoCompactWindow: 2000,
  }));
  writeFileSync(join(f.project, ".claude/settings.json"), '{"autoCompactWindow":1200}');
  writeFileSync(join(f.project, ".claude/settings.local.json"), '{"autoCompactWindow":1100}');
  f.append(usage(749));
  assert.equal(f.prompt(), "");
  f.append(usage(750));
  f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "2000";
  assert.equal(f.prompt(), "");
  f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "bad";
  assert.match(f.prompt(), hint);
  f.append(boundary);
  f.compact();
  f.append(answer([text("next")], { input_tokens: 824 }, "unknown"));
  assert.equal(f.prompt(), "");
  f.append(answer([text("next")], { input_tokens: 825 }, "unknown"));
  assert.match(f.prompt(), hint);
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
