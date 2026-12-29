import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { validProject } from "../src/rules.mjs";
import { validCursorAgentId } from "../src/sessions.mjs";
import { changeCursorRecord, flock } from "./cursor-records.mjs";
import { postCursor } from "./wake.mjs";

function fail(code, status) {
  console.error(JSON.stringify({ code, status }));
  process.exitCode = 1;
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
      // The agent's title. Cursor takes at most 100 characters.
      name: `${project.slice(0, 93)} cursor`,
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
    changeCursorRecord(file, project, seats => ({ ...seats, cursor: agentId }));
  } catch {
    return fail("cursor_record_failed");
  }
  console.log(agentId);
}

main().catch(() => fail("invalid_options"));
