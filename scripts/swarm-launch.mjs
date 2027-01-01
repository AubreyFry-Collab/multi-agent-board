#!/usr/bin/env node
// Start the agents of a registered project, or replace some of them, and wait until they are on the
// board. Without --confirm, it only shows the plan and what is known about each agent.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { validProject, validZone } from "../src/rules.mjs";
import { validCursorAgentId, validSession } from "../src/sessions.mjs";
import { formatSafeError, loadConfig, parseEnvText, runCli } from "./cos-board.mjs";
import { loadPrivateConfig } from "./private-config.mjs";
import { KEYS, VALUES_FILE } from "./project-values.mjs";
import { onSeatHost, SAFE_WORD, seatHostAgentsFile } from "./seat-host.mjs";

const SEATS = {
  claude1: { start: ["--spawn-claude", "1"], valid: id => validSession("claude", id), page: "https://claude.ai/code/" },
  claude2: { start: ["--spawn-claude", "2"], valid: id => validSession("claude", id), page: "https://claude.ai/code/" },
  codex: { start: ["--spawn-codex"], valid: id => validSession("codex", id), page: "https://chatgpt.com/local/" },
  cursor: { start: ["--spawn-cursor"], valid: validCursorAgentId },
};
// The options of swarm-start.sh that this command passes on. --env is missing on purpose, because it
// could name another zone's Codex environment.
const SETTINGS = ["claude-model", "claude-effort", "claude-permission-mode", "claude1-environment", "claude2-environment", "model", "effort", "cursor-model", "cursor-param"];
const STATUS_LINE = /^(claude1|claude2|codex|cursor) ([A-Za-z0-9][A-Za-z0-9:_-]{0,199})((?: --(?:model|effort|permission-mode|environment|env|param) [A-Za-z0-9_.:/@=,+~[\]-]+)*) ?$/;
// Why swarm-start.sh can stop. Its output can come from another computer, so only these texts are shown.
const REASONS = [
  ["Another launch", "Another launch for this project is still running."],
  ["Nothing was started, because of an earlier launch", "An agent was started in the meantime. Show the plan again."],
  ["Cannot write the launch records", "It can't write its launch records."],
  ["Cannot read the launch record", "It can't read a launch record."],
  ["The copy of the project", "The copy of the project arrived incomplete or has unexpected files."],
  ["Existing repository clone failed", "The repository can't be read from GitHub. Check its name and the GitHub token."],
  ...["BOARD.md", ".board/BOARD.md", VALUES_FILE].flatMap(file => [
    ["Expected a regular, non-symlink " + file, `${file} on GitHub is missing or not a normal file.`],
    [file + " is empty", `${file} on GitHub is empty.`],
    [file + " still has values", `${file} on GitHub still has values, but they belong in ${VALUES_FILE} now, and only there.`],
  ]),
  [VALUES_FILE + " is not valid JSON", `${VALUES_FILE} on GitHub is not valid JSON in UTF-8. Look for a comma or a quotation mark that is missing or too much.`],
  ...KEYS.flatMap(key => ["has no", "has an invalid", "has a different", "needs"].map(what => [`${VALUES_FILE} ${what} ${key}`,
    `${VALUES_FILE} on GitHub ${{ "has a different": `has a different ${key} than this launch`, needs: `needs ${key} exactly once, written just like that` }[what] ?? `${what} ${key}`}.`])),
  [".board/BOARD.md still has the placeholder", ".board/BOARD.md on GitHub still has a placeholder."],
  ["BOARD.md", "BOARD.md on GitHub is not filled in, or doesn't fit this zone, project, repository or connector."],
  ["Invalid launch options", "It doesn't accept the settings for an agent."],
  ["No cloud environment", "No cloud environment is set for a Claude account. Put its ID into seat_defaults in private/config.json."],
  ["The --c", "A setting belongs to an agent that isn't started."],
  ["Missing or invalid Cursor API key", "The zone's Cursor key is missing or invalid."],
  ["Set CURSOR_AGENTS_FILE", "CURSOR_AGENTS_FILE is missing."],
  ["Unknown trust zone", "It doesn't know the zone. Check its private/config.json."],
  ["Invalid private config file", "Its private/config.json is invalid."],
  ["Usage:", "Its scripts are older than this one. Update them."],
];
// Both computers have to know the same places of a project's files and the same answer. A change to either gets a new number.
const PLAN = "plan=3 running=";
// This computer has just read the same files of the same commit, so the other one is older if it misses something in them.
const OLDER = /^(?:BOARD\.md has no |Expected a regular)/m;
const NEEDS = /\b(?:git|gh|tmux|claude|codex|python3|flock|node|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g;
const LAUNCH_SECONDS = 480;
const minutes = count => count * 60_000;
const sleep = ms => new Promise(done => { setTimeout(done, ms); });

const USAGE = `Usage: swarm-launch.mjs --zone ZONE --project-id ID --repo OWNER/NAME [--seats LIST | --replace SEAT=LAST ...] [--confirm ID]
Without --confirm, it shows the plan and starts nothing. --confirm needs the exact project ID.
For a first launch, list the agents separated by commas. The default is --seats ${Object.keys(SEATS).join(",")}.
--replace starts only the named agents again. LAST is what the plan shows for the agent.
Settings: [--${SETTINGS.join(" VALUE] [--")} VALUE]
Exit codes: 0 ready or started, 1 refused or failed, 2 wrong options, 3 an agent waits for a person, 4 nothing to start`;

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function readOptions() {
  const text = { type: "string" }, list = { ...text, multiple: true, default: [] };
  let options;
  try {
    options = parseArgs({ options: {
      zone: text, "project-id": text, repo: text, confirm: text, seats: list, replace: list,
      ...Object.fromEntries(SETTINGS.map(name => [name, list])),
    } }).values;
  } catch {
    fail(USAGE, 2);
  }
  const { zone, "project-id": project, repo, confirm } = options;
  const replace = new Map(options.replace.map(entry => entry.split(/=(.*)/s, 2)));
  const seats = options.seats[0]?.split(",") ?? [];
  const settings = SETTINGS.flatMap(name => options[name].flatMap(value => ["--" + name, value]));
  if (!validZone(zone) || !validProject(project)
    || !/^[A-Za-z0-9][A-Za-z0-9-]*\/([A-Za-z0-9_][A-Za-z0-9._-]*(?<!\.git)|\.github(-private)?)$/.test(repo ?? "")
    || (confirm !== undefined && confirm !== project) || replace.size !== options.replace.length
    || options.seats.length > 1 || (seats.length && replace.size)
    || new Set(seats).size !== seats.length || !seats.every(seat => Object.hasOwn(SEATS, seat))
    || ![...replace].every(([seat, last]) => Object.hasOwn(SEATS, seat) && last)
    || !settings.every(word => SAFE_WORD.test(word))) fail(USAGE, 2);
  return { zone, project, repo, confirmed: confirm !== undefined, seats, replace, settings };
}

// The result counts even if nobody reads the output anymore, and closing the terminal doesn't stop a launch.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
process.on("SIGHUP", () => {});

const { zone, project, repo, confirmed, seats, replace, settings } = readOptions();
const deadline = Date.now() + minutes(12);

// Read the zone's own file as data. A variable left over from another zone must not choose a board or an account.
let zoneFile, origin, token, seatHost;
try {
  const { zones, seat_host } = loadPrivateConfig();
  if (!Object.hasOwn(zones, zone)) fail("Unknown trust zone");
  seatHost = seat_host;
  ({ origin, token } = loadConfig({
    zone, env: { ...process.env, BOARD_URL: undefined, TOKEN_COS: undefined }, readFile: (...args) => zoneFile = readFileSync(...args),
  }));
} catch (error) {
  fail(formatSafeError(error));
}
const connector = process.env.CONNECTOR_NAME ?? `agent-board-${zone}`;
const env = { ...process.env };
for (const name of ["CLAUDE_CONFIG_DIR_ACCT1", "CLAUDE_CONFIG_DIR_ACCT2", "CODEX_HOME", "CODEX_CLOUD_ENV_ID", "CURSOR_API_KEY",
  "CURSOR_API_BASE_URL", "CURSOR_AGENTS_FILE"]) delete env[name];
Object.assign(env, parseEnvText(zoneFile), { BOARD_URL: origin, TRUST_ZONE: zone, CONNECTOR_NAME: connector });
for (const name of ["TOKEN_ADMIN", "TOKEN_COS", "TOKEN_POLLER", "TOKEN_VIEWER", "COS_WEBHOOK_SECRET", "BOARD_ENV_FILE"]) delete env[name];

// The only folder that this command deletes. The project has its own folder in it, because the
// repository can have any name.
const dir = mkdtempSync(join(tmpdir(), "swarm-launch-"));
const projects = join(dir, "project");
mkdirSync(projects);
let child;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    const stop = () => fail("Stopped. If a launch had started, show the plan to see how far it got.");
    // Until a script under timeout has ended, it can still create files in the folder that is deleted now.
    // Nothing else is waited for: the program that connects to the seat host may never end.
    if (child?.kill("SIGTERM") && child.spawnfile === "timeout") child.once("exit", stop); else stop();
  });
}

// Output goes to files, because a program that stays behind could keep a pipe open.
let runs = 0;
async function run(program, args, { env, input, seconds }) {
  const files = ["out", "err"].map(name => join(dir, `${name}-${++runs}`));
  const stdio = [input ? openSync(input) : "ignore", ...files.map(file => openSync(file, "w"))];
  const status = await new Promise(done => {
    // Nobody would see a question on the terminal from a program under timeout, so it gets no terminal and fails at once.
    child = spawn(program, args, { env, stdio, detached: program === "timeout", timeout: Math.max(1000, Math.min(seconds * 1000, deadline - Date.now())) });
    child.once("error", () => done(null)).once("exit", done);
  });
  child = undefined;
  stdio.forEach(file => typeof file === "number" && closeSync(file));
  const [stdout, stderr] = files.map(file => readFileSync(file, "utf8"));
  return { status, stdout, stderr };
}

const start = join(import.meta.dirname, "swarm-start.sh");
const target = ["--seats-only", "--project-id", project, "--repo", repo];
const bundle = join(dir, "bundle");
const place = seatHost ? "The seat host" : "This computer";

// Run swarm-start.sh where the agents start, with a copy of the project on its standard input.
function startSeats(...options) {
  if (!seatHost) {
    return run("timeout", ["--kill-after=10", String(LAUNCH_SECONDS), start, ...target, "--directory", "-", ...options],
      { env, input: bundle, seconds: LAUNCH_SECONDS + 20 });
  }
  const remote = onSeatHost({ seatHost, zone, seconds: LAUNCH_SECONDS, settings: [`CONNECTOR_NAME=${connector}`] },
    "/opt/agent-board/scripts/swarm-start.sh", ...target, "--directory", "-", "--cursor-agents-file", seatHostAgentsFile(zone), ...options);
  if (!remote) fail("The command for the seat host has a character that isn't allowed. Check CONNECTOR_NAME.");
  const [program, args, ownEnv] = remote;
  return run(program, args, { env: ownEnv, input: bundle, seconds: LAUNCH_SECONDS + 20 });
}

function knownReason({ stderr }) {
  const lines = stderr.split("\n");
  const missing = lines.find(line => line.startsWith("Missing requirements: "))?.slice(22).match(NEEDS);
  if (missing) return `Missing: ${[...new Set(missing)].join(", ")}.`;
  return REASONS.find(([text]) => lines.some(line => line.startsWith(text)))?.[1];
}
const reason = result => knownReason(result)
  ?? `The cause is unknown${seatHost ? ", for example a lost connection or no permission to use systemd-run" : ""}.`;

// cos-board.mjs keeps the token out of the output and waits when the board asks for it.
async function board(...command) {
  let reply;
  const code = await runCli(command, { env: { BOARD_URL: origin, TOKEN_COS: token }, stdout: text => { reply = text; } });
  return code ? null : JSON.parse(reply);
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const wanted = Object.keys(SEATS).filter(seat => replace.size ? replace.has(seat) : !seats.length || seats.includes(seat));
const skipped = Object.keys(SEATS).filter(seat => !wanted.includes(seat));

// What the launch records and the board know about each agent. Returns a reason if one can't be read.
async function look() {
  const reply = await board("agents", project);
  if (!Array.isArray(reply?.agents)) return "The board can't be read.";
  const answer = await startSeats("--check", ...wanted.flatMap(seat => SEATS[seat].start), ...settings);
  const otherVersion = `${place} has another version of these scripts. Update both.`;
  if (seatHost && answer.status !== 0 && OLDER.test(answer.stderr)) return otherVersion;
  if (answer.status !== 0) return `${place} isn't ready. ${reason(answer)}`;
  const [running, ...lines] = answer.stdout.split("\n").filter(Boolean);
  const found = lines.map(line => STATUS_LINE.exec(line));
  if (!running?.startsWith(PLAN)) return otherVersion;
  if (!["true", "false"].includes(running.slice(PLAN.length)) || found.length !== wanted.length || !found.every((match, i) => match?.[1] === wanted[i])) {
    return `${place} gave an unexpected answer.`;
  }
  return {
    running: running === PLAN + "true",
    cos: reply.agents.some(agent => agent.agent_id === "cos"),
    seats: found.map(([, seat, last, used]) => ({ seat, last, used: used.trim(), ...registration(reply.agents, seat) })),
  };
}

function registration(agents, seat) {
  const row = agents.find(agent => agent.agent_id === seat);
  if (!row) return { session: null };
  const updated = Number.isSafeInteger(row.updated_at) ? row.updated_at : 0;
  return {
    // Without a usable ID, the time of the last update stands for the session. It changes while the agent is alive.
    session: SEATS[seat].valid(row.session_id) ? row.session_id : `unknown-${updated}`,
    status: ["idle", "busy", "offline"].includes(row.status) ? row.status : "unknown status",
    updated: new Date(updated).toISOString().replace(/\..*/, "Z"),
  };
}

const registered = ({ last, session }) => session !== null && (last === "none" || same(last, session));
// The exact text for --replace: the last launch, and the session on the board if it's another one.
const lastText = ({ last, session }) => [...new Set([last, session])].filter(id => id && id !== "none").join(",") || "none";

function describe(entry) {
  const { seat, last, session, status, updated } = entry;
  const onBoard = session === null ? "not on the board" : `on the board as ${session} (${status}, last active ${updated})`;
  if (registered(entry)) return onBoard;
  if (last === "none") return `no launch recorded on ${place.toLowerCase()}`;
  if (SEATS[seat].valid(last)) return `started as ${last}, but that session isn't on the board yet` + (session === null ? "" : `. Another session is ${onBoard}`);
  if (last.startsWith("unknown-")) return `its launch record is damaged, ${onBoard}`;
  return `a launch started at ${last}, but no session ID came back, ${onBoard}`;
}

// What a person has to do for an agent that was started and isn't on the board.
function nextStep(entry) {
  const { seat, last, session, status } = entry;
  const { valid, page } = SEATS[seat];
  if (!valid(last)) return null;
  const where = page ? `Open ${page}${last}` : `Open the agent ${last} at https://cursor.com/agents`;
  if (session === null || status === "offline") {
    const hint = seat.startsWith("claude") ? "A new Claude session may need a click or reply in the app to connect to the board. " : "";
    return `${hint}${seat}: ${where} and send: "Your session ID is ${last}. Register it as session_id, then read the board."`;
  }
  return `${seat}: the board has another session than the last launch. The operator first decides which one stays. Archive nothing before that.\n`
    + `    If the one on the board stays (${session}): make sure that ${last} is gone, or archive it. Then nothing else is needed.\n`
    + `    If the launched one stays (${last}): make sure that ${session} is gone, or archive it. Then ${where[0].toLowerCase()}${where.slice(1)} and type: `
    + `"Take over the ${seat} seat. Your session ID is ${last}. Register it with replace: true, then read the board." A bot must not send this text.`;
}

function showSettings({ seat, used }) {
  const pattern = /--env(?:ironment)? (\S+)/g;
  // As for every setting, the last value counts.
  const environment = seat === "cursor" ? "from .cursor/environment.json in the repository, or Cursor's default"
    : [...used.matchAll(pattern)].at(-1)?.[1] ?? "not set, so Claude takes one from the account's list";
  return `. Settings: ${used.replace(pattern, "").replace(/ +/g, " ").trim() || "the account's own"}. Environment: ${environment}`;
}

function showSeats(seats, withSettings) {
  for (const entry of seats) {
    const { seat, last } = entry;
    console.log(`  ${seat}: ${describe(entry)}` + (withSettings ? showSettings(entry) : ""));
    if (SEATS[seat].valid(last) && seat !== "codex") {
      const title = seat === "cursor" ? `${project.slice(0, 93)} cursor` : `${project} ${seat}`;
      console.log(`    Expected launch title for ${last} is "${title}".`);
    }
  }
}

function showReplace(agents) {
  if (seats.length) console.log("Remove --seats and its list before using --replace. Run the plan without --confirm first.");
  const show = (entries, ...text) => {
    if (entries.length) console.log([...text, ...entries.map(entry => `  --replace ${entry.seat}=${lastText(entry)}`)].join("\n"));
  };
  show(agents.filter(entry => !registered(entry)),
    "To start one of these agents again, a person first has to make sure that no session is left from its last launch.",
    `Look in the agent's account for a session whose title names the project and the agent, such as "${project} ${agents[0].seat}". Then add:`);
  show(agents.filter(registered), "These agents are on the board, so leave them alone. Only if a person knows that a session is gone, replace it with:");
}

// Whether there's text under a heading with the word "Goal", or under a smaller heading below it.
function hasGoal(text) {
  let level = 0;
  // Without comments. Splitting stays fast, also for a huge file with comments that never end.
  const visible = text.split("<!--").map((part, i) => i ? part.split("-->").slice(1).join("-->") : part).join("");
  return visible.split("\n").some(line => {
    const heading = /^(#+) (.*)/.exec(line);
    if (!heading) return level > 0 && /\p{L}/u.test(line.replace(/\*\*(Outcome|Done when)\*\*/, ""));
    if (!level || heading[1].length <= level) level = /(?<!non[- ])\bgoals?\b/i.test(heading[2]) ? heading[1].length : 0;
    return false;
  });
}

// Check the zone and the project on the board, and get the default branch fresh from GitHub.
const reported = await board("zone");
if (!reported) fail("The board can't be read.");
if (reported.trust_zone !== zone) fail("The board belongs to another zone. Check the zone's settings file.");
const entry = (await board("projects"))?.projects?.find(item => item?.project_id === project);
if (!entry) fail("The board has no project with this ID, or can't be read.");
if (entry.status !== "active" || typeof entry.repo !== "string" || !same(entry.repo, repo)) {
  fail("The project is archived, or it's registered with another repository.");
}
// Through timeout, so that a stop or the time limit reaches Git too. Otherwise it would go on and create the folder again.
const clone = await run("timeout", ["--kill-after=10", "120", start, ...target, "--check", "--directory", projects], { env, seconds: 140 });
if (clone.status !== 0) {
  fail(`This computer can't check the project. ${knownReason(clone) ?? "The cause is unknown, for example a copy from GitHub that takes longer than 2 minutes."}`);
}
const git = (...args) => run("git", ["-C", join(projects, repo.split("/")[1]), ...args], { env, seconds: 60 });
const commit = (await git("rev-parse", "HEAD")).stdout.trim();
if (!/^[0-9a-f]{40,64}$/.test(commit) || (await git("bundle", "create", "-q", bundle, "HEAD", "--branches")).status !== 0) {
  fail("The project can't be packed for the launch.");
}

const before = await look();
if (typeof before === "string") fail(before);
console.log(`Zone: ${zone}\nProject: ${project}\nRepository: https://github.com/${repo}\nCommit: ${commit} (the newest on GitHub)`);
console.log(`Agents start on: ${seatHost ? "the seat host" : "this computer"}\nAgents:`);
showSeats(before.seats, true);
if (seats.length && skipped.length) console.log(`Not starting: ${skipped.join(", ")}`);
if (!before.cos) console.log(`cos isn't registered. Register it with: node scripts/cos-board.mjs --zone ${zone} register ${project}`);
if (before.running) fail("A launch for this project is still running. Show the plan again in a few minutes.");

if (replace.size) {
  const old = before.seats.filter(entry => replace.get(entry.seat) !== lastText(entry));
  if (old.length) {
    showReplace(old);
    fail(`Refused: --replace doesn't name the last launch of ${old.map(({ seat }) => seat).join(", ")}. Nothing was started.`);
  }
} else if (before.seats.some(entry => lastText(entry) !== "none")) {
  const missing = before.seats.filter(entry => !registered(entry));
  missing.map(nextStep).filter(Boolean).forEach(text => console.log(text));
  showReplace(before.seats);
  if (!missing.length) fail(`All ${skipped.length ? "selected" : "four"} agents are on the board. Nothing was started.`, 4);
  fail("Refused: this project was launched before. Nothing was started.", missing.every(nextStep) ? 3 : 1);
}
if (before.seats.every(entry => lastText(entry) === "none")) {
  const brains = [];
  for (const file of ["BRAIN.md", ".project/PROJECT-BRAIN.md"]) brains.push((await git("show", `HEAD:${file}`)).stdout);
  if (!brains.some(hasGoal) || /Who benefits and what changes for them\?|What observable result proves success\?/.test(brains.join("\n"))) {
    fail('Refused: BRAIN.md on GitHub has no goal yet. Write it under the heading "Goal", replace the template\'s questions and push it first.');
  }
}
if (replace.size) console.log("A person must have checked that no session is left from the last launch of these agents.");
if (!confirmed) {
  console.log(`Ready to start ${wanted.join(", ")}. Nothing was started. To start, repeat the command with --confirm ${project}`);
  process.exit(0);
}

console.log(`Starting ${wanted.join(", ")}. Allow up to 8 minutes for startup. The whole command allows 12 minutes, including registration.`);
const launchStart = Date.now();
const launch = await startSeats(...wanted.flatMap(seat => SEATS[seat].start), ...settings,
  ...before.seats.flatMap(({ seat, last }) => ["--replace", `${seat}=${last}`]));
if (launch.status !== 0 && Date.now() - launchStart >= LAUNCH_SECONDS * 1000) console.log("The launch reached its limit of 8 minutes and was stopped.");
// The result comes from the records and the board, not from an exit code: a connection can drop while
// the seat host goes on, and a launch that was stopped can still look like a success.
if (launch.status !== 0 && !knownReason(launch)) await sleep(10_000);
let after = await look();
while ((typeof after === "string" || after.running) && Date.now() < deadline) {
  await sleep(10_000);
  after = await look();
}
if (typeof after === "string") fail(`The launch was sent, but its result can't be read. ${after} Show the plan again before you do anything else.`);
if (after.running) fail("The launch is still running. Show the plan again in a few minutes.");
const started = after.seats.filter(({ last }, i) => last !== before.seats[i].last);
if (!started.length) fail(`No launch was recorded. ${reason(launch)} Show the plan again before you try once more.`);

console.log("Waiting for the agents to register on the board, for up to 4 minutes.");
const expected = started.filter(({ seat, last }) => SEATS[seat].valid(last));
for (const end = Math.min(deadline, Date.now() + minutes(4)); !expected.every(registered) && Date.now() < end;) {
  await sleep(10_000);
  const reply = await board("agents", project);
  if (Array.isArray(reply?.agents)) after.seats.forEach(entry => Object.assign(entry, registration(reply.agents, entry.seat)));
}
console.log("Agents:");
showSeats(after.seats);
const missing = after.seats.filter(entry => !started.includes(entry) || !registered(entry));
if (!missing.length) {
  console.log(`Done. All of these agents are on the board: ${wanted.join(", ")}`);
  process.exit(0);
}
missing.map(nextStep).filter(Boolean).forEach(text => console.log(text));
const lost = missing.filter(entry => !started.includes(entry) || !nextStep(entry));
if (lost.length) showReplace(lost);
fail(lost.length ? "Not every agent was started." : "Every agent was started, but not all of them are on the board yet. Show the plan again to check.", lost.length ? 1 : 3);
