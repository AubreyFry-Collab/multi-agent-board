#!/usr/bin/env node
// What a project leaves on the computer that started its agents: its launch records and its entry in the
// zone's cursor-agents.json. swarm-delete.sh runs this there, and with --confirm only after the board has
// confirmed that the project is gone. Without --confirm, it changes nothing and prints what is there.
// The answer is one line of JSON. "state" stands for all of it. --confirm needs it back and clears nothing
// if anything has changed since, because a new project can use the same ID. Running it twice does no harm.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, rmdirSync, rmSync, statSync } from "node:fs";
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

async function main() {
  const text = { type: "string" };
  const { "project-id": project, confirm, state, "archive-cursor": archive, "cursor-agents-file": file } =
    parseArgs({ options: { "project-id": text, confirm: text, state: text, "archive-cursor": text, "cursor-agents-file": text } }).values;
  const { TRUST_ZONE: zone, HOME: home } = process.env;
  if (!validProject(project) || !validZone(zone) || !home || !isAbsolute(home) || (file && !isAbsolute(file))
    || (confirm !== undefined && (confirm !== project || !state))
    || (archive !== undefined && (confirm === undefined || !validCursorAgentId(archive)))) throw new Error("invalid_options");

  // The same folder and the same lock as in swarm-start.sh.
  const folder = join(home, ".local/state/agent-board/launches", zone, project);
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
  const started = Object.keys(SEATS).map(seat => readOptional(() => readFileSync(join(folder, seat), "utf8")) ?? null);
  // A Cursor agent was started, so there's an entry somewhere. Never call that "nothing left".
  if (!(file && existsSync(file)) && started[3]?.split("\n").some(validCursorAgentId)) throw new Error("no_cursor_agents_file");
  const agents = file ? readCursorRecords(file) : {};
  const saved = Object.hasOwn(agents, project);
  const entry = JSON.stringify(agents[project]);
  const cursor = saved && validCursorAgentId(agents[project]?.cursor) ? agents[project].cursor : null;
  const shared = cursor !== null && Object.keys(agents)
    .some(other => other !== project && String(agents[other]?.cursor).toLowerCase() === cursor.toLowerCase());
  const now = createHash("sha256").update(JSON.stringify([records, started, saved && entry])).digest("hex");

  if (confirm === undefined) {
    // Every session that was ever started for the project, not only the last one.
    const sessions = Object.entries(SEATS).flatMap(([seat, valid], i) =>
      [...new Set((started[i] ?? "").split("\n").filter(valid))].map(id => [seat, id]));
    const launch = readOptional(() => openSync(lockFile, "r"));
    const running = launch !== undefined && !flock(["--shared", "--nonblock", "3"], launch);
    if (launch !== undefined) closeSync(launch);
    return { records, sessions, saved, cursor, shared, running, state: now };
  }
  if (state !== now) throw new Error("changed");

  // Only the agent that was started for this project and that the person has seen in the preview.
  let archived = null;
  if (archive !== undefined) {
    if (cursor?.toLowerCase() !== archive.toLowerCase()) throw new Error("changed");
    archived = shared ? "shared" : await postCursor(`/v1/agents/${cursor}/archive`, {}, { env: process.env })
      .then(({ ok, status }) => ok ? "yes" : status === 404 ? "gone" : "no", () => "no");
  }
  if (saved) changeCursorRecord(file, project, current => {
    if (JSON.stringify(current) !== entry) throw new Error("changed");
  });
  if (records) {
    for (const name of [...Object.keys(SEATS), "lock"]) rmSync(join(folder, name), { force: true });
    // Fails if there's anything else in the folder, so nothing unknown is deleted.
    rmdirSync(folder);
    closeSync(lock);
  }
  return { cleared: true, archived };
}

main().then(answer => console.log(JSON.stringify(answer)), error => {
  console.error(/^[a-z_]+$/.test(error.message) ? error.message : "clear_failed");
  process.exitCode = 1;
});
