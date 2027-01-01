#!/usr/bin/env node
// What a project leaves on the computer that started its agents: its launch records and its entry in the
// zone's cursor-agents.json. swarm-delete.sh runs this there, and with --confirm only after the board has
// confirmed that the project is gone. Without --confirm, it changes nothing and prints what is there.
// The answer is one line of JSON. "state" stands for all of it. --confirm needs it back and clears nothing
// if anything has changed since, because a new project can use the same ID. Running it twice does no harm.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { validProject, validZone } from "../src/rules.mjs";
import { validCursorAgentId, validSession } from "../src/sessions.mjs";
import { changeCursorRecord, flock, readCursorRecords } from "./cursor-records.mjs";
import { postCursor } from "./wake.mjs";

const SEATS = {
  claude1: id => validSession("claude", id), claude2: id => validSession("claude", id),
  codex: id => validSession("codex", id), cursor: validCursorAgentId,
};

function readOptional(read) {
  try {
    return read();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// Only complete lines count as evidence of a launch. A truncated write may end in a valid-looking ID.
function completeLines(record) {
  return (record ?? "").split("\n").slice(0, -1);
}

// swarm-start.sh writes this complete marker before the new session has an ID.
const launchStart = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z-[0-9a-f]{8}$/;

// Return only the status of an ID in this project's plan. Never send other projects' records back.
function usage(root, project, file, seat, id) {
  try {
    if (seat === "cursor") {
      if (!file) return "unknown";
      const agents = readCursorRecords(file);
      for (const [name, entry] of Object.entries(agents)) {
        if (name === project) continue;
        if (entry?.cursor != null && !validCursorAgentId(entry.cursor)) return "unknown";
        if (entry?.cursor?.toLowerCase() === id.toLowerCase()) return "saved";
      }
    }
    const seats = seat.startsWith("claude") ? ["claude1", "claude2"] : [seat];
    for (const other of readOptional(() => readdirSync(root, { withFileTypes: true })) ?? []) {
      if (!other.isDirectory()) return "unknown";
      if (other.name === project) continue;
      for (const name of seats) {
        const path = join(root, other.name, name);
        const record = readOptional(() => lstatSync(path));
        if (!record) continue;
        if (!record.isFile()) return "unknown";
        const lines = readFileSync(path, "utf8");
        if (lines.split("\n").some(line => line.toLowerCase() === id.toLowerCase())) return "launch";
        const last = completeLines(lines).at(-1);
        if (!lines.endsWith("\n") || (!SEATS[name](last) && !launchStart.test(last))) return "unknown";
      }
    }
    return "free";
  } catch {
    return "unknown";
  }
}

// The wording that a real session followed. The ID is already checked, and nothing from the board goes in.
const askArchive = id => `The project of this session is gone, and its operator has approved archiving this session. Archive exactly the session ${id}, which is this one, with your tool for archiving sessions. Don't archive any other session and never delete one. If you don't have such a tool, answer only: no tool`;
const ARCHIVED = "is archived and cannot accept new messages";
// A sleeping session first has to wake up. Tests may shorten the wait; production keeps 90 seconds.
const waitMs = process.env.CLAUDE_ARCHIVE_WAIT_MS === undefined ? 90_000 : Math.max(0, Number(process.env.CLAUDE_ARCHIVE_WAIT_MS) || 0);

function claudeDir(seat) {
  const dir = process.env[seat === "claude1" ? "CLAUDE_CONFIG_DIR_ACCT1" : "CLAUDE_CONFIG_DIR_ACCT2"];
  return dir && isAbsolute(dir) ? dir : null;
}

function askClaude(id, dir) {
  const { HOME, PATH, LANG, USER } = process.env;
  return new Promise(resolve => {
    const child = spawn("claude", ["-p", askArchive(id), "--cloud", id, "--output-format", "json"], {
      env: { HOME, PATH, LANG, USER, CLAUDE_CONFIG_DIR: dir }, cwd: HOME, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const take = chunk => { if (out.length < 4096) out += chunk; };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let done = false;
    const finish = text => { if (!done) { done = true; clearTimeout(timer); resolve(text); } };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      finish(out);
    }, 20_000);
    child.on("error", () => finish(""));
    child.on("close", () => finish(out));
  });
}

async function requestClaude(seat, id) {
  const dir = claudeDir(seat);
  if (!dir) return { id, dir: null, already: false };
  try {
    return { id, dir, already: (await askClaude(id, dir)).includes(ARCHIVED) };
  } catch {
    return { id, dir, already: false };
  }
}

// One check, and never a third message. Only the exact archived words count.
async function checkClaude(asked) {
  if (!asked.dir) return "no";
  if (asked.already) return "yes";
  try {
    return (await askClaude(asked.id, asked.dir)).includes(ARCHIVED) ? "yes" : "no";
  } catch {
    return "no";
  }
}

function archiveCodex(thread) {
  // As for wakes, pass only the CLI settings. Keep cleanup independent of the installed poller version.
  const { HOME, PATH, LANG, USER, XDG_CONFIG_HOME, CODEX_HOME } = process.env;
  const script = join(import.meta.dirname, "archive-codex-cloud.py");
  const result = spawnSync("python3", ["-B", script, thread], {
    env: { HOME, PATH, LANG, USER, XDG_CONFIG_HOME, CODEX_HOME }, cwd: HOME,
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 256, timeout: 40_000, killSignal: "SIGKILL",
  });
  if (result.status === 0) return "yes";
  if (result.status === 3) return "gone";
  const reason = result.stdout?.trim();
  return result.status === 1 && /^(?:version|(?:old|screen|timeout|closed|active|exit) \d+\.\d+\.\d+)$/.test(reason) ? reason : "no";
}

async function main() {
  const text = { type: "string" };
  const list = { type: "string", multiple: true, default: [] };
  const options = {
    "project-id": text, confirm: text, state: text, "cursor-agents-file": text,
    registered: list, "archive-cursor": list, "archive-codex": list, "archive-claude1": list, "archive-claude2": list,
  };
  const { "project-id": project, confirm, state, "cursor-agents-file": file, registered,
    "archive-codex": threads, "archive-cursor": cursors, "archive-claude1": claude1, "archive-claude2": claude2 } = parseArgs({ options }).values;
  const { TRUST_ZONE: zone, HOME: home } = process.env;
  const board = registered.map(pair => pair.split("="));
  const targets = [...claude1.map(id => ["claude1", id]), ...claude2.map(id => ["claude2", id]),
    ...threads.map(id => ["codex", id]), ...cursors.map(id => ["cursor", id])];
  const valid = pair => pair.length === 2 && Object.hasOwn(SEATS, pair[0]) && SEATS[pair[0]](pair[1]);
  if (!validProject(project) || !validZone(zone) || !home || !isAbsolute(home) || (file && !isAbsolute(file))
    || (confirm !== undefined && (confirm !== project || !state))
    || (targets.length && confirm === undefined) || !board.every(valid) || !targets.every(valid)
    || new Set(targets.map(([, id]) => id.toLowerCase())).size !== targets.length) throw new Error("invalid_options");

  // The same folder and the same lock as in swarm-start.sh.
  const root = join(home, ".local/state/agent-board/launches", zone);
  const folder = join(root, project);
  const lockFile = join(folder, "lock");
  const records = Boolean(readOptional(() => statSync(folder)));
  let lock;
  if (confirm !== undefined && records) {
    lock = openSync(lockFile, "a", 0o600);
    // If somebody else cleared the folder while this one waited, the lock is on a file that's gone.
    if (!flock(["--exclusive", "--timeout", "10", "3"], lock)
      || readOptional(() => statSync(lockFile))?.ino !== fstatSync(lock).ino) throw new Error("launch_running");
  }
  // From here on, no launch can change the records that are cleared below.
  const started = Object.keys(SEATS).map(seat => readOptional(() => {
    const path = join(folder, seat);
    if (!lstatSync(path).isFile()) throw new Error("invalid_launch_record");
    return readFileSync(path, "utf8");
  }) ?? null);
  // A Cursor agent was started, so there's an entry somewhere. Never call that "nothing left".
  if (!(file && existsSync(file)) && started[3]?.split("\n").some(validCursorAgentId)) throw new Error("no_cursor_agents_file");
  const agents = file ? readCursorRecords(file) : {};
  const saved = Object.hasOwn(agents, project);
  const entry = JSON.stringify(agents[project]);
  const cursor = saved && validCursorAgentId(agents[project]?.cursor) ? agents[project].cursor : null;
  const sessions = Object.entries(SEATS).flatMap(([seat, valid], i) =>
    [...new Set(completeLines(started[i]).filter(valid))].map(id => [seat, id]));
  if (cursor) sessions.push(["cursor", cursor]);
  const known = [...board, ...sessions];
  // Registration disappears with the board. Bind that pre-deletion snapshot to the seat host's state too.
  const now = createHash("sha256").update(JSON.stringify([records, started, saved && entry, registered])).digest("hex");
  const check = (seat, id) => usage(root, project, file, seat, id);
  if (confirm === undefined) {
    const checks = Object.fromEntries(known.map(([seat, id]) => [id, check(seat, id)]));
    const launch = readOptional(() => openSync(lockFile, "r"));
    const running = launch !== undefined && !flock(["--shared", "--nonblock", "3"], launch);
    if (launch !== undefined) closeSync(launch);
    return { records, sessions, saved, checks, running, state: now };
  }
  // Validate the entire batch before the first request. A final check can remove a target, never add one.
  if (state !== now || targets.some(([seat, id]) => !known.some(([s, value]) => seat === s && id === value))) {
    throw new Error("changed");
  }
  const results = {};
  const pending = [];
  for (const [seat, id] of targets) {
    const use = check(seat, id);
    if (use !== "free") results[id] = use;
    else pending.push([seat, id]);
  }
  const claude = pending.filter(([seat]) => seat === "claude1" || seat === "claude2");
  const others = pending.filter(([seat]) => seat !== "claude1" && seat !== "claude2");
  // Ask every Claude session at once, use the wait for Codex and Cursor, then check every Claude session at once.
  const askedAt = Date.now();
  const asked = await Promise.all(claude.map(async ([seat, id]) => [seat, id, await requestClaude(seat, id)]));
  await Promise.all(others.map(async ([seat, id]) => {
    // Claude requests run first, so check again right before this call.
    const use = check(seat, id);
    if (use !== "free") { results[id] = use; return; }
    if (seat === "codex") results[id] = archiveCodex(id);
    else results[id] = await postCursor(`/v1/agents/${id}/archive`, {}, { env: process.env })
      .then(({ ok, status, conflict }) => ok || (status === 409 && conflict === "agent_archived") ? "yes"
        : status === 404 ? "not-found" : status === 410 ? "gone" : "no", () => "no");
  }));
  if (asked.some(([, , entry]) => entry.dir && !entry.already)) {
    const left = waitMs - (Date.now() - askedAt);
    if (left > 0) await new Promise(resolve => setTimeout(resolve, left));
  }
  await Promise.all(asked.map(async ([seat, id, entry]) => {
    // The wait can be long enough for another project to record this ID.
    if (entry.dir && !entry.already) {
      const use = check(seat, id);
      if (use !== "free") { results[id] = use; return; }
    }
    results[id] = await checkClaude(entry);
  }));
  if (saved) changeCursorRecord(file, project, current => {
    if (JSON.stringify(current) !== entry) throw new Error("changed");
  });
  if (records) {
    for (const name of [...Object.keys(SEATS), "lock"]) rmSync(join(folder, name), { force: true });
    // Fails if there's anything else in the folder, so nothing unknown is deleted.
    rmdirSync(folder);
    closeSync(lock);
  }
  return { cleared: true, results };
}

main().then(answer => console.log(JSON.stringify(answer)), error => {
  console.error(/^[a-z_]+$/.test(error.message) ? error.message : "clear_failed");
  process.exitCode = 1;
});
