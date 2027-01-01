#!/usr/bin/env node
// Read-only checks before and after updating a zone. See docs/skills/update-board/SKILL.md.
// No message text or credentials go into the report or the snapshot.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { validProject, validZone } from "../src/rules.mjs";
import { defaultConfigDir, parseEnvText, validateBoardUrl } from "./cos-board.mjs";

const USAGE = "Usage: node scripts/rollout-check.mjs before|after <zone> [--env-file PATH] [--snapshot PATH] [--tasks]";
const TOKEN = /^[!-~]+$/;
const MAX_AGE_MS = 2 * 60 * 60 * 1000;

class Stop extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

function parseArgs(argv) {
  const [step, zone, ...rest] = argv;
  if ((step !== "before" && step !== "after") || !validZone(zone)) throw new Stop(USAGE, 2);
  const options = { step, zone };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--tasks" && !options.tasks) { options.tasks = true; continue; }
    const value = rest[++i];
    if ((flag !== "--env-file" && flag !== "--snapshot") || !value || value.startsWith("--") || options[flag]) throw new Stop(USAGE, 2);
    options[flag] = value;
  }
  return options;
}

function loadZone(options, env = process.env) {
  const { zone } = options;
  const path = options["--env-file"] ?? join(env.BOARD_CONFIG_DIR ?? defaultConfigDir(env), `${zone}.env`);
  let vars;
  try { vars = parseEnvText(readFileSync(path, "utf8")); }
  catch { throw new Stop("not checked: the zone settings file cannot be read"); }
  const allowLocal = vars.ALLOW_INSECURE_LOCALHOST === "1";
  let origin;
  try { origin = validateBoardUrl(vars.BOARD_URL ?? "", allowLocal); }
  catch { throw new Stop("not checked: BOARD_URL is missing or not allowed"); }
  const keyName = vars.TOKEN_POLLER ? "TOKEN_POLLER" : "TOKEN_COS";
  const token = vars[keyName];
  if (!token || !TOKEN.test(token) || token.includes(",")) throw new Stop(`not checked: ${keyName} is missing or not allowed`);
  const local = allowLocal && (origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost"));
  const waitMs = local && /^\d+$/.test(env.ROLLOUT_CHECK_WAIT_MS ?? "") ? Number(env.ROLLOUT_CHECK_WAIT_MS) : 20_000;
  const limitMs = local && /^\d+$/.test(env.ROLLOUT_CHECK_LIMIT_MS ?? "") ? Number(env.ROLLOUT_CHECK_LIMIT_MS) : 120_000;
  // A poller can read posts but cannot request /api/overview.
  const overviewKey = options.tasks && (vars.TOKEN_VIEWER ? "TOKEN_VIEWER" : "TOKEN_COS");
  if (overviewKey && (!vars[overviewKey] || !TOKEN.test(vars[overviewKey]) || vars[overviewKey].includes(","))) {
    throw new Stop("not checked: --tasks needs TOKEN_VIEWER or TOKEN_COS in the zone file");
  }
  return { origin, token, keyName, waitMs, limitMs, overviewKey, overviewToken: overviewKey && vars[overviewKey] };
}

async function get(config, path, auth) {
  let response;
  try {
    response = await fetch(config.origin + path, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: auth ? { authorization: `Bearer ${config.token}` } : {},
    });
  } catch { throw new Stop("not checked: a read failed"); }
  let data;
  try { data = await response.json(); }
  catch { throw new Stop("not checked: a read failed"); }
  if (!response.ok) throw new Stop("not checked: a read failed");
  return data;
}

async function waitForHealth(config) {
  const started = Date.now();
  await sleep(config.waitMs);
  while (Date.now() - started <= config.limitMs) {
    try {
      const health = await get(config, "/health", false);
      if (health?.ok === true) return;
    } catch { /* The old Worker can still be the one answering. */ }
    if (Date.now() - started + 1000 > config.limitMs) break;
    await sleep(1000);
  }
  throw new Stop("not checked: the board did not answer in time");
}

// Reads every post, also of an archived project, so each board has been opened once. sum is a checksum of everything that
// must never change about the posts up to through. The snapshot holds only this number, and nothing of a post.
async function allPosts(config, project, through = Infinity) {
  const sum = createHash("sha256");
  // Always from the first post: without since_seq, a read with TOKEN_COS starts where cos stopped reading.
  let since = 0, newest = null;
  for (let page = 0; page < 10_000; page++) {
    const query = new URLSearchParams({ ack: "false", limit: "100", since_seq: String(since), max_bytes: "262144" });
    const data = await get(config, `/api/projects/${project}/posts?${query}`, true);
    if (!Array.isArray(data?.posts) || typeof data.has_more !== "boolean") throw new Stop("not checked: a read failed");
    const ids = data.posts.map(post => post?.id);
    if (ids.some(id => !Number.isSafeInteger(id) || id < 1) || ids.some((id, i) => id <= (i ? ids[i - 1] : since))) {
      throw new Stop("not checked: paging stalled");
    }
    if (data.has_more && ids.length === 0) throw new Stop("not checked: paging stalled");
    for (const { id, author, to, title, body, body_omitted, kind, reply_to, created_at } of data.posts) {
      if (body_omitted || typeof body !== "string" || typeof author !== "string" || typeof to !== "string"
          || typeof kind !== "string" || !Number.isSafeInteger(created_at)
          || !(title === null || typeof title === "string") || !(reply_to === null || Number.isSafeInteger(reply_to))) {
        throw new Stop("not checked: incomplete post");
      }
      if (id <= through) sum.update(JSON.stringify([id, author, to, title, body, kind, reply_to, created_at]) + "\n");
    }
    if (ids.length) { newest = ids.at(-1); since = newest; }
    if (!data.has_more) return { newest_post_id: newest, sum: sum.digest("hex") };
  }
  throw new Stop("not checked: paging stalled");
}

// Compare only the fields shared by the two releases. The overview is bounded and
// may lag the board. A difference needs an explanation, even when the posts match.
function taskLines(view) {
  const invalid = () => { throw new Stop("not checked: incomplete task overview"); };
  const number = n => Number.isSafeInteger(n) && n >= 0 ? n : invalid();
  const seat = name => typeof name === "string" && /^[a-z][a-z0-9]*$/.test(name) ? name : invalid();
  const optional = (value, check) => value === null ? "-" : check(value);
  if (!view || !["agents", "questions", "open", "finished", "questions_closed"].every(k => Array.isArray(view[k]))
      || !view.agents.length) invalid();
  const lines = ["open_total", "answered_total", "questions_total"].map(k => `${k} ${number(view[k])}`);
  lines.push(`plan ${view.plan === null ? "-" : number(view.plan?.id)}`);
  for (const a of view.agents) lines.push(`seat ${seat(a.agent_id)}`);
  for (const q of view.questions) lines.push(`question #${number(q.id)}`);
  for (const p of view.open) {
    if (!["open", "answered", "claimed"].includes(p.status)) invalid();
    lines.push(`#${number(p.id)} to ${seat(p.to)} ${p.status} holder ${optional(p.claimed_by, seat)} until ${optional(p.lease_expires_at, number)}`);
  }
  for (const key of ["finished", "questions_closed"]) {
    for (const p of view[key]) {
      lines.push(`${key} #${number(p.id)} by ${optional(p.closed_by, seat)} in ${optional(p.closed_in, number)}`);
    }
  }
  return lines.sort();
}

async function addTasks(config, zone, projects) {
  const { overviewToken: token } = config;
  const data = await get({ ...config, token }, "/api/overview", true);
  if (data?.trust_zone !== zone || !Array.isArray(data.projects)) throw new Stop("not checked: wrong or missing overview");
  const active = new Map(projects.filter(p => p.status === "active").map(p => [p.project_id, p]));
  for (const row of data.projects) {
    if (row.status === "archived") continue;
    const project = active.get(row.project_id);
    if (row.status !== "active" || !project) throw new Stop("not checked: active projects differ from overview");
    if (!Number.isSafeInteger(row.reported_at) || row.reported_at <= 0 || !row.overview) {
      throw new Stop(`not checked: ${row.project_id} has no dated task overview`);
    }
    project.reported_at = row.reported_at;
    project.tasks = taskLines(row.overview);
    active.delete(row.project_id);
  }
  if (active.size) throw new Stop("not checked: missing active project in overview");
}

async function snapshot(config, zone, before = []) {
  const health = await get(config, "/health", false);
  if (health?.ok !== true) throw new Stop("not checked: /health did not say the board is available");
  const named = await get(config, "/api/zone", true);
  if (named?.trust_zone !== zone) throw new Stop("not checked: /api/zone does not name this zone");
  const listed = await get(config, "/api/projects", true);
  if (!Array.isArray(listed?.projects)) throw new Stop("not checked: a read failed");
  const seen = new Set();
  const projects = [];
  for (const row of listed.projects) {
    if (!validProject(row?.project_id) || (row.status !== "active" && row.status !== "archived")) {
      throw new Stop("not checked: a read failed");
    }
    if (seen.has(row.project_id)) throw new Stop("not checked: a project is listed twice");
    seen.add(row.project_id);
    const old = before.find(p => p.project_id === row.project_id);
    projects.push({ project_id: row.project_id, status: row.status, ...await allPosts(config, row.project_id, old ? old.newest_post_id ?? 0 : undefined) });
  }
  projects.sort((a, b) => a.project_id.localeCompare(b.project_id));
  if (config.overviewKey) await addTasks(config, zone, projects);
  return { zone, taken_at: new Date().toISOString(), projects, tasks: Boolean(config.overviewKey) };
}

function readSnapshot(path, zone, { allowUsed = false } = {}) {
  let before;
  try { before = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Stop("not checked: the before snapshot cannot be read"); }
  const taken = Date.parse(before?.taken_at);
  if (before?.zone !== zone || !Array.isArray(before.projects) || !Number.isFinite(taken)) {
    throw new Stop("not checked: the before snapshot cannot be read");
  }
  if (!allowUsed && before.used_at) throw new Stop("not checked: the before snapshot was already used");
  return { before, ageMs: Date.now() - taken };
}

async function stillReadable(config, project, id) {
  const query = new URLSearchParams({ ack: "false", limit: "1", since_seq: String(id - 1), max_bytes: "262144" });
  const data = await get(config, `/api/projects/${project}/posts?${query}`, true);
  return data?.posts?.[0]?.id === id;
}

function table(rows) {
  return ["project  status  newest  result", ...rows].join("\n");
}

function wakeNote(projects) {
  return projects.length === 0
    ? "Wake test skipped: this zone has no projects."
    : "Wake test stays by hand: this zone has projects.";
}

function retire(path, before) {
  writeFileSync(path, JSON.stringify({ ...before, used_at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  const used = existsSync(path + ".used") ? `${path}.used-${Date.now()}` : path + ".used";
  renameSync(path, used);
}

async function main(argv, env = process.env) {
  const options = parseArgs(argv);
  const config = loadZone(options, env);
  console.log(`Read with ${config.keyName}.`);
  const snapshotPath = options["--snapshot"] ?? join(env.BOARD_CONFIG_DIR ?? defaultConfigDir(env), `rollout-${options.zone}.json`);
  if (options.step === "before" && existsSync(snapshotPath)) {
    const { before, ageMs } = readSnapshot(snapshotPath, options.zone, { allowUsed: true });
    if (!before.used_at && ageMs < MAX_AGE_MS) throw new Stop(`not checked: a snapshot from the last 2 hours is still unused: ${snapshotPath}`);
  }
  if (options.step === "after") await waitForHealth(config);
  const earlier = options.step === "after" ? readSnapshot(snapshotPath, options.zone) : null;
  if (earlier && Boolean(earlier.before.tasks) !== Boolean(options.tasks)) {
    throw new Stop("not checked: use the same --tasks setting as before");
  }
  if (options.tasks) console.log(`Compare active task overviews with ${config.overviewKey}.`);
  const now = await snapshot(config, options.zone, earlier?.before.projects);
  if (options.step === "before") {
    writeFileSync(snapshotPath, JSON.stringify(now) + "\n", { mode: 0o600 });
    const rows = now.projects.map(row => `${row.project_id}  ${row.status}  ${row.newest_post_id ?? "empty"}  recorded`);
    console.log(table(rows.length ? rows : ["(none)  -  -  recorded"]));
    console.log(wakeNote(now.projects));
    return 0;
  }
  const { before, ageMs } = earlier;
  console.log(`Snapshot is ${Math.max(0, Math.round(ageMs / 60000))} minutes old.`);
  if (ageMs > MAX_AGE_MS) throw new Stop("not checked: the before snapshot is older than 2 hours");
  const current = new Map(now.projects.map(row => [row.project_id, row]));
  const rows = [];
  const explain = [];
  let failed = false;
  for (const old of before.projects) {
    const row = current.get(old.project_id);
    if (!row) { rows.push(`${old.project_id}  missing  -  missing`); failed = true; continue; }
    current.delete(old.project_id);
    const notes = [];
    if (old.newest_post_id !== null && (row.newest_post_id === null || row.newest_post_id < old.newest_post_id)) {
      notes.push("newest ID is lower"); failed = true;
    } else if ((row.newest_post_id ?? 0) > (old.newest_post_id ?? 0)) notes.push("new posts");
    if (old.newest_post_id !== null && !await stillReadable(config, old.project_id, old.newest_post_id)) {
      notes.push("recorded post cannot be read"); failed = true;
    }
    // Without a checksum from before, nobody can say that nothing has changed.
    if (!old.sum) { notes.push("no checksum in the before snapshot"); failed = true; }
    else if (row.sum !== old.sum) { notes.push("an earlier post has changed or is missing"); failed = true; }
    if (row.status !== old.status) {
      notes.push(`status changed from ${old.status} to ${row.status}`);
      explain.push(`${row.project_id} status`);
      if (options.tasks) failed = true;
    } else if (options.tasks && row.status === "active") {
      // The registry can keep serving the previous deployment's report even
      // after the board has answered a post read. Compare registry clocks only.
      if (!Array.isArray(old.tasks) || !old.tasks.length || !Number.isSafeInteger(old.reported_at) || old.reported_at <= 0) {
        throw new Stop(`not checked: ${row.project_id} has no dated task baseline`);
      }
      if (row.reported_at <= old.reported_at) {
        notes.push("no newer task report, retry after this board reports");
        failed = true;
      }
      const was = new Set(old.tasks), is = new Set(row.tasks);
      for (const line of was) if (!is.has(line)) explain.push(`${row.project_id} before ${line}`);
      for (const line of is) if (!was.has(line)) explain.push(`${row.project_id} after ${line}`);
    }
    rows.push(`${row.project_id}  ${row.status}  ${row.newest_post_id ?? "empty"}  ${notes.join("; ") || "same"}`);
  }
  for (const row of current.values()) {
    if (options.tasks && row.status === "active") failed = true;
    rows.push(`${row.project_id}  ${row.status}  ${row.newest_post_id ?? "empty"}  new project`);
  }
  console.log(table(rows.length ? rows : ["(none)  -  -  same"]));
  console.log(wakeNote(before.projects));
  if (explain.length) console.log("look at: " + explain.join("\n"));
  if (failed) { console.log("not checked: comparison failed"); return 1; }
  if (explain.length) return 3;
  retire(snapshotPath, before);
  console.log("all right");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error(error instanceof Stop ? error.message : "not checked: a read failed");
    process.exitCode = error instanceof Stop ? error.code : 1;
  });
}

export { main };
