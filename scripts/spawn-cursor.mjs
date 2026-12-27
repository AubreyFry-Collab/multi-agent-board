import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { validProject } from "../src/rules.mjs";
import { validCursorAgentId } from "../src/sessions.mjs";
import { postCursor } from "./wake.mjs";

function fail(code, status) {
  console.error(JSON.stringify({ code, status }));
  process.exitCode = 1;
}

function flock(args, fd = "ignore") {
  return spawnSync("flock", args, {
    stdio: ["ignore", "ignore", "ignore", fd], env: { PATH: process.env.PATH },
  }).status === 0;
}

function record(file, project, agentId) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A crash may leave a temporary file behind. Each launch owns a fresh one.
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  let lock;
  try {
    // Serialize merges on the directory because each rename changes the
    // record's inode. Closing the descriptor or crashing releases the lock.
    lock = openSync(dirname(file), "r");
    if (!flock(["--exclusive", "--timeout", "30", "3"], lock)) throw new Error();
    let records = {};
    try {
      records = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error();
    const seats = Object.hasOwn(records, project) ? records[project] : {};
    if (!seats || typeof seats !== "object" || Array.isArray(seats)) throw new Error();
    records[project] = { ...seats, cursor: agentId };
    writeFileSync(fd, JSON.stringify(records) + "\n");
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  } finally {
    if (lock !== undefined) closeSync(lock);
    closeSync(fd);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: "string" }, "repo-url": { type: "string" }, prompt: { type: "string" },
    "record-file": { type: "string" }, "agent-id": { type: "string" },
    model: { type: "string" }, param: { type: "string", multiple: true, default: [] }, check: { type: "boolean" },
  } });
  const { project, prompt, model, param } = values;
  if (model !== undefined && !/^[a-zA-Z0-9]\S*$/.test(model)) return fail("invalid_model");
  // Split at the first equals sign. Each parameter belongs to the chosen model.
  const params = param.map(text => /^(?<id>[^\s=]+)=(?<value>\S+)$/.exec(text)?.groups);
  if (params.includes(undefined) || new Set(params.map(({ id }) => id)).size < params.length) return fail("invalid_param");
  if (params.length && model === undefined) return fail("param_without_model");
  // Check the options above and exit without creating anything.
  if (values.check) return;
  const file = values["record-file"] ?? process.env.CURSOR_AGENTS_FILE;
  const agentId = values["agent-id"] ?? `bc-${randomUUID()}`;
  const url = new URL(values["repo-url"]);
  if (!validProject(project) || !prompt || !file
    || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return fail("invalid_options");
  }
  if (!validCursorAgentId(agentId)) return fail("invalid_cursor_agent_id");
  if (!flock(["--version"])) return fail("cursor_record_unavailable");
  let response;
  try {
    response = await postCursor("/v1/agents", {
      agentId, prompt: { text: prompt }, repos: [{ url: values["repo-url"] }],
      ...(model !== undefined && { model: { id: model, ...(params.length && { params }) } }),
    }, { env: process.env });
  } catch {
    return fail("cursor_create_failed");
  }
  if (!response.ok) {
    const conflict = response.status === 409 && response.conflict === "agent_id_conflict";
    return fail(conflict ? "agent_id_conflict" : "cursor_create_failed", response.status);
  }
  if (response.idMismatch || (response.id !== undefined
    && (!validCursorAgentId(response.id) || response.id.toLowerCase() !== agentId.toLowerCase()))) {
    return fail("cursor_create_id_mismatch", response.status);
  }
  try {
    record(file, project, agentId);
  } catch {
    return fail("cursor_record_failed");
  }
  console.log(agentId);
}

main().catch(() => fail("invalid_options"));
