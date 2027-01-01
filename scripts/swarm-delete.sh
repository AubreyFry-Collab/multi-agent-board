#!/usr/bin/env bash
set -euo pipefail
export -n TOKEN_ADMIN CURSOR_API_KEY

usage() {
  echo 'Usage: swarm-delete.sh --project-id SLUG [--archive] [--directory PARENT [--delete-dir]] [--keep-leftovers] [--confirm SLUG --shown CODE]' >&2
  echo '       swarm-delete.sh --project-id SLUG --leftovers [--confirm SLUG --shown CODE]' >&2
  echo 'Dry run by default. To execute, repeat it with --confirm and --shown, as its last line says. The code stands' >&2
  echo 'for what the dry run showed. If that has changed, nothing happens.' >&2
  echo 'A deletion also clears what the project left on the computer that starts the agents. --keep-leftovers leaves' >&2
  echo 'that alone, and --leftovers clears it later, once the project is gone from the board.' >&2
  echo 'Exit codes: 0 ready or done, 1 refused or failed, 2 wrong options, 3 deleted, but something is left to clear' >&2
  exit 2
}
fail() { echo "$1" >&2; exit 1; }

project='' archive=false delete_dir=false parent='' confirm='' shown='' leftovers=clear
while (( $# )); do
  case $1 in
    --archive) archive=true; shift; continue ;;
    --delete-dir) delete_dir=true; shift; continue ;;
    --keep-leftovers) [[ $leftovers == clear ]] || usage; leftovers=keep; shift; continue ;;
    --leftovers) [[ $leftovers == clear ]] || usage; leftovers=only; shift; continue ;;
    --project-id) (( $# >= 2 )) || usage; project=$2 ;;
    --confirm) (( $# >= 2 )) && [[ -z $confirm && -n $2 ]] || usage; confirm=$2 ;;
    --shown) (( $# >= 2 )) && [[ -z $shown && $2 =~ ^[0-9a-f]{16}$ ]] || usage; shown=$2 ;;
    --directory) (( $# >= 2 )) && [[ -n $2 && $2 != -* ]] || usage; parent=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ $project =~ ^[a-z0-9][a-z0-9_-]{0,99}$ ]] || usage
[[ -z $confirm ]] || [ "$confirm" = "$project" ] || fail '--confirm must match --project-id exactly'
[[ -z $shown || -n $confirm ]] || usage
[[ $delete_dir == false || -n $parent ]] || fail 'Pass --directory PARENT with --delete-dir'
[[ $leftovers != only || ( $archive == false && -z $parent ) ]] || usage
: "${BOARD_URL:?Set BOARD_URL}" "${TOKEN_ADMIN:?Set TOKEN_ADMIN}" "${TRUST_ZONE:?Set TRUST_ZONE}"
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
node "$scripts/private-config.mjs" "$TRUST_ZONE" >/dev/null || exit 1

# Keep the token and the key out of both argv and the child environment.
node --input-type=module - "$project" "$archive" "$delete_dir" "$parent" "$confirm" "$shown" "$leftovers" "$scripts" \
  3<<<"$TOKEN_ADMIN" 4<<<"${CURSOR_API_KEY:-}" <<'NODE'
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [id, archive, deleteDir, parent, confirm, shown, leftovers, scripts] = process.argv.slice(2);
const load = file => import(pathToFileURL(join(scripts, file)).href);
const { validCursorAgentId, validSession } = await load("../src/sessions.mjs");
const { isBot } = await load("../src/rules.mjs");
const { loadPrivateConfig } = await load("private-config.mjs");
const { onSeatHost, seatHostAgentsFile } = await load("seat-host.mjs");
const { KEYS, readValues, VALUES_FILE } = await load("project-values.mjs");
const origin = process.env.BOARD_URL.replace(/\/$/, "");
const zone = process.env.TRUST_ZONE;
const [token, cursorKey] = [3, 4].map(fd => readFileSync(fd, "utf8").slice(0, -1));
const { seat_host: seatHost } = loadPrivateConfig();
const place = seatHost ? "the seat host" : "this computer";
const agentsFile = seatHost ? seatHostAgentsFile(zone) : process.env.CURSOR_AGENTS_FILE && resolve(process.env.CURSOR_AGENTS_FILE);
function fail(message) {
  console.error(message);
  process.exit(1);
}
if (!/^[!-~]+$/.test(token) || token.includes(",")) fail("Invalid admin credential");
if (!URL.canParse(origin) || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) {
  fail("Use an HTTPS board origin without credentials, path or query");
}

function request(path, method = "GET") {
  return fetch(new URL(path, origin), {
    method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { authorization: "Bearer " + token },
  }).catch(() => null);
}

const httpStatus = response => response ? "HTTP " + response.status : "no HTTP response";

async function api(path, method = "GET", optional = false) {
  const response = await request(path, method);
  const data = response?.status === 200 ? await response.json().catch(() => null) : null;
  if (data === null) {
    const message = `Board ${method} ${path} failed (${httpStatus(response)})`;
    if (!optional) fail(message);
    console.error("Warning: " + message);
  }
  return data;
}

async function listProjects() {
  const { projects, has_more } = await api("/api/projects");
  if (has_more || !Array.isArray(projects) || projects.some(p => typeof p?.project_id !== "string"
    || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(p.project_id))) fail("Invalid project list (HTTP 200)");
  return projects;
}
const findProject = async () => (await listProjects()).find(p => p.project_id === id);

async function checkDeleteSupport(path) {
  // Probe the route without changing the board, particularly before archiving.
  const response = await request(path);
  if (response?.status !== 405 || !response.headers.get("allow")?.split(/\s*,\s*/).includes("DELETE")) {
    fail(`Board DELETE support not confirmed by GET ${path} (${httpStatus(response)})`);
  }
}

async function deleteProject(path) {
  const response = await request(path + "?confirm=" + confirm, "DELETE");
  const deleted = response?.ok ? await response.json().catch(() => null) : null;
  if (deleted?.project_id === id && deleted.deleted === true) {
    console.log("Deleted project " + id + ". GitHub repository unchanged.");
    return;
  }
  const message = `Board DELETE ${path} not confirmed (${httpStatus(response)})`;
  // Never override a refusal or a contradictory success response. A timeout,
  // truncated body or server error can happen after the delete committed.
  const ambiguous = !response || response.status === 408 || response.status >= 500 || (response.ok && deleted === null);
  if (!ambiguous) fail(message);
  console.error("Warning: " + message + ". Checking the project list.");
  if (await findProject()) fail("Project deletion not confirmed. The project ID is still present.");
  console.log("Verified project " + id + " is gone. GitHub repository unchanged.");
}

async function postCount(path) {
  // Admin previews have no cursor. Bound the scan even if a live board keeps growing.
  let count = 0, since = 0;
  for (let page = 0; page < 100; page++) {
    const data = await api(path + "/posts?ack=false&max_bytes=262144&since_seq=" + since, "GET", true);
    if (!Array.isArray(data?.posts)) break;
    const last = data.posts.at(-1)?.id;
    if (data.posts.length && (!Number.isSafeInteger(last) || last <= since)) break;
    count += data.posts.length;
    if (data.has_more === false) return count;
    if (!data.has_more || !data.posts.length) break;
    since = last;
  }
  return count ? "at least " + count + " (incomplete)" : "unavailable";
}

function inspectCheckout(repo) {
  if (typeof repo !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/([a-zA-Z0-9_][a-zA-Z0-9._-]*(?<!\.git)|\.github(-private)?)$/.test(repo)) {
    return { detail: "no safe path for the registered repository" };
  }
  const name = repo.split("/")[1];
  const root = resolve(parent);
  const target = join(root, name);

  function readRegular(file) {
    if (!lstatSync(file).isFile()) return "";
    return readFileSync(file, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  }

  // Accept the ordinary GitHub clone formats. Never run Git, follow config
  // includes or print a remote URL (which could contain credentials).
  function matchesOrigin() {
    const urls = [];
    let inOrigin = false;
    for (const raw of readRegular(join(name, ".git", "config")).split("\n")) {
      const line = raw.trim();
      if (line.endsWith("\\") || /^\[include/i.test(line)) return false;
      if (line.startsWith("[")) {
        const remote = /^\[remote\s+"([^"\\]+)"\]\s*(?:[#;].*)?$/i.exec(line);
        if (!remote && /^\[remote\b/i.test(line)) return false;
        inOrigin = remote?.[1] === "origin";
      } else if (inOrigin && /^url\s*=/i.test(line)) {
        urls.push(line.slice(line.indexOf("=") + 1).trim());
      }
    }
    return urls.length === 1 && ["https://github.com/", "git@github.com:", "ssh://git@github.com/"]
      .some(prefix => urls[0] === prefix + repo || urls[0] === prefix + repo + ".git");
  }

  function verified(dir) {
    if (!dir.isDirectory() || realpathSync(name) !== target || dir.dev !== lstatSync(".", { bigint: true }).dev
      || !lstatSync(join(name, ".git")).isDirectory() || !matchesOrigin()) return false;
    // The same choice and the same checks as in swarm-start.sh. As soon as one of the two new files is there, the project
    // has moved, and both have to be right. Neither BOARD.md may have values of its own anymore, maybe those of another
    // project. If anything is missing or in doubt, the folder stays.
    const there = file => {
      try { return lstatSync(join(name, file)); } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      }
    };
    const rules = join(".board", "BOARD.md");
    if (there(VALUES_FILE) || there(rules)) {
      if (!there(".board")?.isDirectory()) return false;
      const old = new RegExp(`^(${KEYS.join("|")})=|\\{\\{[A-Z_]+\\}\\}`, "m");
      for (const doc of there("BOARD.md") ? [rules, "BOARD.md"] : [rules]) {
        const text = there(doc) ? readRegular(join(name, doc)) : "";
        if (!text.trim() || old.test(text)) return false;
      }
      let values;
      try { values = readValues(name); } catch { return false; }
      return values.BOARD_URL === origin && values.TRUST_ZONE === zone && values.REPO_FULL_NAME === repo && values.PROJECT_ID === id;
    }
    const doc = readRegular(join(name, "BOARD.md"));
    // Compare complete values in Markdown or shell assignments, never source the file.
    const values = new Set(doc.split(/[\s`*"'|=<>()[\],]+/));
    const field = /\bproject[ _-]id\b[`*"' \t]*[:=|][`*"' \t]*([\w.-]+)/i.exec(doc);
    return values.has(origin) && values.has(zone) && (values.has(repo) || values.has("https://github.com/" + repo))
      && (field ? field[1] === id : values.has(id));
  }

  let original;
  const failure = { target, detail: "unsafe or inaccessible path" };
  try {
    const home = realpathSync(homedir());
    if (parent.split("/").includes("..") || root === "/" || root === home || realpathSync(root) !== root
      || dirname(target) !== root || [home, process.cwd()].some(path => path === target || path.startsWith(target + "/"))) {
      return failure;
    }
    // Pin the parent as our working directory across the network requests.
    process.chdir(root);
    original = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!original) return { target, detail: "missing" };
    failure.detail = "exists, verification failed";
    if (!verified(original)) return failure;
  } catch { return failure; }
  return {
    target, detail: "exists, verification passed",
    // Another folder at the same path isn't what the person has seen. A number can be used again, so also its birth.
    folder: [target, original.dev, original.ino, original.birthtimeNs].join(" "),
    remove() {
      const current = lstatSync(name, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || !verified(current)) {
        fail("Checkout changed during deletion");
      }
      rmSync(name, { recursive: true });
    },
  };
}

// Run swarm-clear.mjs where the agents start. Returns its answer, or null if there is no usable one. It can
// come from another computer, so only what fits the formats below is ever shown.
async function seatComputer(...options) {
  // Each Codex terminal and Cursor request has its own deadline. Leave time for the locks and cleanup.
  // Claude sessions are asked together, then checked together after about 90 seconds.
  const claude = options.some(option => option === "--archive-claude1" || option === "--archive-claude2");
  const seconds = options.reduce((n, option) => n + (option === "--archive-codex" ? 40 : option === "--archive-cursor" ? 10 : 0), 60) + (claude ? 130 : 0);
  const command = ["--project-id", id, ...options, ...(agentsFile ? ["--cursor-agents-file", agentsFile] : [])];
  const [program, args, env] = seatHost
    ? onSeatHost({ seatHost, zone, seconds }, "/usr/bin/env", "node", "/opt/agent-board/scripts/swarm-clear.mjs", ...command) ?? []
    : [process.execPath, [join(scripts, "swarm-clear.mjs"), ...command], { ...process.env, CURSOR_API_KEY: cursorKey }];
  if (!program) return null;
  // Output goes to a file, because a program that stays behind could keep a pipe open.
  const dir = mkdtempSync(join(tmpdir(), "swarm-delete-"));
  try {
    const out = openSync(join(dir, "out"), "w");
    const status = await new Promise(done => {
      spawn(program, args, { env, stdio: ["ignore", out, "ignore"], timeout: (seconds + 20) * 1000, killSignal: "SIGKILL" })
        .once("error", () => done(null)).once("exit", done);
    });
    closeSync(out);
    return status === 0 ? JSON.parse(readFileSync(join(dir, "out"), "utf8")) : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SEATS = {
  claude1: id => validSession("claude", id), claude2: id => validSession("claude", id),
  codex: id => validSession("codex", id), cursor: validCursorAgentId,
};
const validStart = entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string"
  && Object.hasOwn(SEATS, entry[0]) && SEATS[entry[0]](entry[1]);
const registrations = agents => agents.map(agent => [agent?.agent_id, agent?.session_id]).filter(validStart);
const boardArgs = registered => registered.flatMap(([seat, session]) => ["--registered", `${seat}=${session}`]);

// Use the same validated registration snapshot on both calls, even after deletion.
async function lookForLeftovers(agents = []) {
  const registered = registrations(agents);
  const left = await seatComputer(...boardArgs(registered));
  if (!left || !["records", "saved", "running"].every(key => typeof left[key] === "boolean")
    || !Array.isArray(left.sessions) || !left.sessions.every(validStart) || !/^[0-9a-f]{64}$/.test(left.state)
    || !left.checks || typeof left.checks !== "object" || Array.isArray(left.checks)
    || ![...registered, ...left.sessions].every(([, id]) => ["free", "saved", "launch", "unknown"].includes(left.checks[id]))) return null;
  if (left.running) fail("A launch for this project is still running. Try again in a few minutes");
  return { ...left, registered };
}

const CURSOR_PAGE = "https://cursor.com/agents, if no other project uses it";

// The sessions that work in the other projects, by project. With "gone", this project is gone, so one with its ID
// is a new one and counts too, and the answer is null if that can't be read.
async function sessionsElsewhere(projects, gone = false) {
  const elsewhere = new Map();
  elsewhere.bots = new Map();
  for (const project_id of projects.map(p => p.project_id).sort()) {
    if (project_id === id && !gone) continue;
    const { agents: others, has_more } = await api("/api/projects/" + project_id + "/agents", "GET", gone) ?? {};
    if (has_more || !Array.isArray(others) || others.some(agent => !agent || typeof agent.agent_id !== "string"
      || (agent.session_id !== null && typeof agent.session_id !== "string"))) {
      if (gone) return null;
      fail("Invalid agent list");
    }
    for (const other of others) {
      if (typeof other.session_id === "string") elsewhere.set(other.session_id.toLowerCase(), project_id);
      if (isBot(other.agent_id)) elsewhere.bots.set(other.agent_id, project_id);
    }
  }
  return elsewhere;
}

// Every session that is registered with the project or was started for it, and what happens to it.
// A session that also works in another project always stays, and without "elsewhere" nobody knows that.
function planSessions(elsewhere, agents, left) {
  const registered = agents.filter(agent => Object.hasOwn(SEATS, agent?.agent_id));
  const all = new Map();
  function add([seat, session], source) {
    // Claude IDs are opaque. UUID spelling can differ in case between the board and the launcher.
    const key = seat.startsWith("claude") ? session : session.toLowerCase();
    if (!all.has(key)) all.set(key, { seat, session });
    all.get(key)[source] = true;
  }
  for (const entry of registrations(registered)) add(entry, "current");
  for (const entry of left?.sessions ?? []) add(entry, "started");
  const plan = [...all.values()].map(({ seat, session, current, started }) => {
    const use = left?.checks[session];
    const other = elsewhere?.has(session.toLowerCase()) ? "it also works in the project " + elsewhere.get(session.toLowerCase())
      : use === "launch" ? "it's also in another project's launch records"
      : use === "saved" ? "it's also the saved Cursor agent of another project" : null;
    const unknown = !elsewhere || use === "unknown";
    const archives = !unknown && !other && left !== null;
    const from = [current && "on the board now", started && "started for this project",
      current && !started && left && "no matching launch record"].filter(Boolean).join(", ");
    const page = { codex: "https://chatgpt.com/local/" + session, cursor: CURSOR_PAGE }[seat];
    const next = other ? `Stays, because ${other}.`
      : unknown ? "Not archived: can't check now whether another project uses it too. Check that before anybody archives it."
      : archives && seat !== "cursor" ? `This command tries to archive it and checks the result. If unconfirmed, a person checks ${page ?? "https://claude.ai/code/" + session}`
      : archives ? "This command archives it."
      : page ? `A person archives it at ${page}`
      : `A person opens https://claude.ai/code/${session} and chooses Archive in the ⋯ menu. An agent of the same account with a tool for it can do that instead, but never for its own session.`;
    const label = `  ${seat}: ${session} (${from})`;
    return { seat, started, archives, stays: Boolean(other), session, label, text: `${label}\n    ${next}` };
  });
  const lost = registered.filter(agent => !SEATS[agent.agent_id](agent.session_id))
    .map(({ agent_id }) => ({ text: `  ${agent_id}: registered without a usable session ID\n    A person looks for it in the agent's account.` }));
  return [...plan, ...lost];
}

// A bot has no session, and nothing of it is on the computer that starts the agents. But its key and its address stay
// when the project goes.
function showBots(agents, elsewhere) {
  for (const { agent_id: bot } of agents.filter(agent => isBot(agent?.agent_id))) {
    const other = elsewhere?.bots.get(bot);
    console.log(`Bot           ${bot} ` + (other ? `also has a seat in the project ${other}, so its key and its address stay.`
      : !elsewhere ? "can have another seat in this zone, but that can't be checked now. Look with cos-board.mjs seats before you remove its key and its address."
      : 'has no other seat in this zone. After the deletion, remove its key and its address, see "Remove a bot" in SETUP.md.'));
  }
}

function showSessions(plan) {
  if (leftovers === "only") {
    console.log("The board no longer has the original registrations. Check the list printed at deletion for Claude, Codex and Cursor sessions that may still need archiving.");
    if (!plan.length) return;
  }
  console.log("Sessions      " + (plan.length ? "(only archive them, never delete them)" : "(none)"));
  // Keep the IDs visible before cleanup starts. The archive result follows the seat host's reply.
  for (const entry of plan) {
    const line = confirm && entry.archives ? entry.label : entry.text;
    console.log(confirm ? line.replace("on the board now", "on the board at deletion") : line);
  }
}

// The plan again, right before anything is archived, because a session can start to work elsewhere at any time.
// What stayed in the confirmed plan always stays.
async function planAgain(plan, elsewhere, agents, left) {
  const now = planSessions(elsewhere, agents, left);
  return now.map((entry, i) => plan[i].stays ? plan[i] : entry);
}

// The projects right now, or null if that can't be read.
async function projectsNow() {
  const { projects, has_more } = await api("/api/projects", "GET", true) ?? {};
  return Array.isArray(projects) && !has_more && projects.every(p => typeof p?.project_id === "string" && /^[a-z0-9][a-z0-9_-]{0,99}$/.test(p.project_id)) ? projects : null;
}

const names = left => [left.records && "its launch records", left.saved && "its saved Cursor agent"].filter(Boolean).join(" and ");
const later = `scripts/swarm-delete.sh --project-id ${id} --leftovers`;
const noFile = "CURSOR_AGENTS_FILE isn't set, so nobody checked for a saved Cursor agent.";
const cantRead = `can't be read now${agentsFile ? "" : ", or CURSOR_AGENTS_FILE has to name the file that the launch used"}`;

// Stands for everything that the dry run showed and that --confirm would delete, clear or archive. So the
// confirmed run does exactly that or nothing.
function codeFor(plan, left, project, folder) {
  const shows = [zone, id, leftovers, project?.repo, project?.created_at, project?.status, folder, left?.state, plan.map(entry => entry.text).sort()];
  return createHash("sha256").update(JSON.stringify(shows.map(value => value ?? null))).digest("hex").slice(0, 16);
}
function checkCode(code) {
  if (!shown) fail("--shown is missing. Nothing was changed. Use both options from the last line of the approved dry run.");
  if (shown !== code) fail("The --shown code does not match the current plan. Nothing was changed. Run the dry run again and review it before confirming.");
}

// The seat host's response is untrusted. Never print arbitrary command output.
function codexReason(result) {
  if (result === "version") return "The Codex CLI version could not be read. ";
  const match = typeof result === "string" && /^(old|screen|timeout|closed|active|exit) (\d+\.\d+\.\d+)$/.exec(result);
  if (!match) return "";
  const [, reason, version] = match;
  if (reason === "old") return `Codex ${version} is older than 0.180.0. `;
  if (reason === "timeout") return `Codex ${version} did not respond in time. `;
  if (reason === "closed") return `Codex ${version} closed before the script was done. `;
  if (reason === "active") return `Codex ${version} still showed the thread as active afterwards. `;
  if (reason === "exit") return `Codex ${version} did not confirm the thread when it closed. `;
  return `Codex ${version} shows a screen the script doesn't recognize. `;
}

// Returns whether nothing is left. The board has confirmed before that the project is gone.
async function clearLeftovers(plan, left, projects) {
  // Somebody can use the ID again at any time, so "projects" is what the board said right before. If a new
  // project starts even after that, its records differ from what "left" stands for, and swarm-clear.mjs refuses.
  if (!projects) {
    console.log(`Not cleared: can't check whether the ID is used again. To clear what is left on ${place}: ${later}`);
    return false;
  }
  if (projects.some(p => p.project_id === id)) {
    for (const entry of plan.filter(entry => entry.archives)) {
      console.log(`${entry.seat} ${entry.session} was not archived because the project ID is in use again.`);
    }
    console.log(`Not cleared: a new project uses the ID ${id} now. "When a project is deleted" in SETUP.md says how to clear what the old one left on ${place}.`);
    return false;
  }
  const targets = plan.filter(entry => entry.archives);
  const answer = await seatComputer("--confirm", id, "--state", left.state, ...boardArgs(left.registered),
    ...targets.flatMap(({ seat, session }) => [`--archive-${seat}`, session]));
  const cleared = answer?.cleared === true;
  if (cleared && names(left)) console.log(`Cleared on ${place}: ${names(left)}.`);
  if (!cleared) console.log(`Not confirmed: something of the project can still be on ${place}. To clear it: ${later}`);
  for (const { seat, session, started } of targets) {
    const result = answer?.results?.[session];
    const name = (seat === "cursor" ? "Cursor agent " : seat === "codex" ? "Codex thread " : "Claude session ") + session;
    if (result === "yes") console.log(`Archived the ${name}`);
    else if (result === "launch") console.log(`The ${name} stays, because it's also in another project's launch records.`);
    else if (result === "saved") console.log(`The ${name} stays, because it's also the saved Cursor agent of another project`);
    else if ((seat === "claude1" || seat === "claude2") && (result === "unknown" || result === undefined)) {
      console.log(result === "unknown"
        ? `The ${name} was not archived. Check for other projects before archiving at https://claude.ai/code/${session}`
        : `Archive status unknown for the ${name}. No confirmation came from ${place}. Check for other projects before archiving at https://claude.ai/code/${session}`);
    } else if (seat === "claude1" || seat === "claude2") console.log(`Claude archive not confirmed. A person opens https://claude.ai/code/${session} and chooses Archive in the ⋯ menu.`);
    else if (seat === "cursor" && result === "not-found" && !started) {
      console.log(`The ${name} is already gone, or in another account. Check with the owner.`);
    } else if (result === "gone" || (seat === "cursor" && result === "not-found")) console.log(`The ${name} is already gone`);
    else if (seat === "codex") console.log(`Codex archive not confirmed. ${codexReason(result)}A person has to check https://chatgpt.com/local/${session} and rule out other projects before archiving.`);
    else if (result === "unknown") console.log(`The ${name} was not archived. Check for other projects before archiving at ${CURSOR_PAGE}`);
    else if (result === "no") console.log(`Could not archive the ${name}. The archive request failed. A person archives it at ${CURSOR_PAGE}`);
    else console.log(`Archive status unknown for the ${name}. No confirmation came from ${place}. A person checks whether it still needs archiving at ${CURSOR_PAGE}`);
  }
  return cleared;
}

async function listAgents(path) {
  const { agents, has_more } = await api(path + "/agents") ?? {};
  if (has_more || !Array.isArray(agents)) fail("Invalid agent list");
  if (agents.some(agent => agent?.status === "busy")) {
    console.error("Warning: At least one agent is busy. Its session may still be active after deletion.");
  }
  return agents;
}

if ((await api("/api/zone"))?.trust_zone !== zone) fail("Board trust zone mismatch or verification failed");
const projects = await listProjects();
const project = projects.find(p => p.project_id === id);

if (leftovers === "only") {
  if (project) fail("The project is still on the board, or its ID is used again. Nothing was changed");
  const left = await lookForLeftovers();
  if (!left) fail(`Nothing was changed. What is left on ${place} ${cantRead}`);
  const plan = planSessions(await sessionsElsewhere(projects), [], left);
  const code = codeFor(plan, left);
  const clears = confirm && names(left);
  if (clears) checkCode(code);
  const now = clears ? await projectsNow() : null;
  const final = clears ? await planAgain(plan, now && await sessionsElsewhere(now, true), [], left) : plan;
  console.log(`The initial check found no project ${id} on the board of ${zone}.`);
  showSessions(final);
  console.log(`Left on ${place}: ${names(left) || "nothing"}`);
  if (!agentsFile) console.log(noFile);
  if (!names(left)) process.exit(0);
  if (confirm) process.exit(await clearLeftovers(final, left, now) ? 0 : 3);
  console.log(`Dry run. To clear it, repeat with --confirm ${id} --shown ${code}`);
  process.exit(0);
}

if (!project) fail("Project not found");
if (project.status !== "active" && project.status !== "archived") fail("Unknown project status");

const path = "/api/projects/" + id;
const active = project.status === "active";
const removeDir = deleteDir === "true";
const checkout = removeDir || (!confirm && parent) ? inspectCheckout(project.repo) : null;
const needsArchive = active && archive !== "true";
const unsafe = removeDir && !checkout.remove;

if (confirm && needsArchive) fail("Project is active. Archive it first or pass --archive");
if (confirm && unsafe) fail("Refusing unsafe or unverified checkout");
await checkDeleteSupport(path);

if (!confirm) {
  console.log("Dry run. No changes will be made.");
  console.log("Trust zone    " + zone);
  console.log("project_id    " + id);
  console.log("Status        " + project.status);
  const agents = await listAgents(path);
  console.log("Registered agents " + (agents.length ? "(status, last update)" : "(none)"));
  for (const { agent_id, status, updated_at } of agents) {
    const updated = Number.isFinite(updated_at) && new Date(updated_at).toJSON();
    console.log("  " + agent_id + "  " + status + "  " + (updated || "unknown"));
  }
  console.log("Posts         " + await postCount(path));
  const left = leftovers === "clear" ? await lookForLeftovers(agents) : null;
  const elsewhere = await sessionsElsewhere(projects), plan = planSessions(elsewhere, agents, left);
  showSessions(plan);
  showBots(agents, elsewhere);
  if (left && !agentsFile) console.log(noFile);
  if (left) console.log(`Left on ${place}: ${names(left) || "nothing"}` + (names(left) ? ". Would be cleared after the deletion." : ""));
  else console.log(`Left on ${place}: ${leftovers === "keep" ? "not checked, because of --keep-leftovers" : cantRead}. To clear it after the deletion: ${later}`);
  if (checkout) console.log("Local checkout  " + (checkout.target || "") + " (" + checkout.detail + ")");
  if (needsArchive) console.log("Would refuse to delete an active project without --archive.");
  if (unsafe) console.log("Would refuse deletion because the checkout could not be verified.");
  const ready = !needsArchive && !unsafe;
  if (ready) {
    console.log(active ? "Would archive first, then permanently delete the board." : "Would permanently delete the archived board.");
  }
  console.log(ready && removeDir
    ? "Would remove the checkout including uncommitted work, unpushed commits, local branches, stashes and ignored files."
    : "No local files would be removed.");
  if (ready) console.log(`To execute, repeat with --confirm ${id} --shown ${codeFor(plan, left, project, removeDir && checkout.folder)}`);
  else process.exitCode = 1;
} else {
  // Before anything is changed, because it refuses while a launch is running.
  const agents = await listAgents(path);
  const left = leftovers === "clear" ? await lookForLeftovers(agents) : null;
  const plan = planSessions(await sessionsElsewhere(projects), agents, left);
  checkCode(codeFor(plan, left, project, removeDir && checkout.folder));
  if (active) {
    const archived = await api(path + "/archive", "POST");
    if (archived?.project_id !== id || archived.status !== "archived") fail("Project archive not confirmed");
    console.log("Archived project " + id);
  }
  await deleteProject(path);
  // From here on the project is gone, so whatever fails next is only reported.
  const now = await projectsNow();
  const elsewhere = now && await sessionsElsewhere(now, true), final = await planAgain(plan, elsewhere, agents, left);
  showSessions(final);
  showBots(agents, elsewhere);
  if (left && !agentsFile) console.log(noFile);
  if (!left) {
    // Never clear what nobody has seen: the launch records can name sessions that aren't on the board.
    console.log(`Not cleared: what the project left on ${place}. To clear it: ${later}`);
    if (leftovers === "clear") process.exitCode = 3;
  } else if ((names(left) || final.some(entry => entry.archives)) && !await clearLeftovers(final, left, now)) process.exitCode = 3;
  if (removeDir) {
    try { checkout.remove(); }
    catch { fail("Project deleted but local checkout removal failed"); }
    console.log("Removed local checkout");
  }
}
NODE
