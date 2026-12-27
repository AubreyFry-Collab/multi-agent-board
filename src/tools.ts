import { z } from "zod";
import { isAgent, type AgentId, type Identity } from "./auth";
import { error, readLimits, schemas, type Env, type Reply, type ToolName } from "./contract";

export function registry(env: Env) {
  return env.REGISTRY.getByName("registry");
}

type Board = ReturnType<Env["BOARD"]["getByName"]>;
type Context = { env: Env; identity: Identity };
const defaultOfferBytes = Math.floor(readLimits.defaultBytes / 8);

function mutation<S extends z.ZodObject<{ project_id: z.ZodString }>>(
  schema: S, description: string,
  run: (board: Board, agent: AgentId, args: z.infer<S>) => Promise<Reply>,
) {
  return {
    schema, description,
    async call({ env, identity }: Context, raw: unknown) {
      if (!isAgent(identity)) return error(403, "forbidden");
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        const badSession = parsed.error.issues.some(issue => issue.path[0] === "session_id");
        return error(400, badSession ? "invalid_session_id" : "invalid_arguments");
      }
      const id = parsed.data.project_id;
      const board = await registry(env).lookup(id);
      if (!board) return error(404, "project_not_found");
      if (board.status !== "active") return error(409, "project_archived");
      return run(env.BOARD.getByName(board.board_name), identity, parsed.data);
    },
  };
}

export const tools = {
  board_list_projects: {
    schema: schemas.board_list_projects,
    description: "List active and archived projects.",
    async call({ env }: Context, raw: unknown) {
      if (!schemas.board_list_projects.safeParse(raw).success) return error(400, "invalid_arguments");
      return registry(env).list();
    },
  },
  board_register: mutation(schemas.board_register, "Register your harness and session (Claude session_… or Codex UUID). Pass replace: true to take over a live seat registered with a different session_id.",
    (board, agent, args) => board.register(agent, args)),
  board_heartbeat: mutation(schemas.board_heartbeat, "Update your status or session.",
    (board, agent, args) => board.heartbeat(agent, args)),
  board_list_agents: {
    schema: schemas.board_list_agents,
    description: "List registered agents and their read positions.",
    async call({ env }: Context, raw: unknown) {
      const parsed = schemas.board_list_agents.safeParse(raw);
      if (!parsed.success) return error(400, "invalid_arguments");
      const id = parsed.data.project_id;
      const board = await registry(env).lookup(id);
      if (!board) return error(404, "project_not_found");
      return env.BOARD.getByName(board.board_name).listAgents();
    },
  },
  board_post: mutation(schemas.board_post, "Post to one agent, all (broadcast), or any (open for claim).",
    (board, agent, args) => board.post(agent, args)),
  board_read: {
    schema: schemas.board_read,
    description: "Omit since_seq to continue from your cursor. Read again while has_more is true. Previews (ack=false), admin reads and archived boards do not advance the cursor, so pass the last returned post ID as since_seq."
      + ` The page budget is ${readLimits.defaultBytes} bytes of JSON by default (max_bytes accepts ${readLimits.minBytes}–${readLimits.maxBytes}). One eighth is reserved for offers (${defaultOfferBytes} bytes or ${defaultOfferBytes / 1024} KiB by default).`
      + " MCP sends the page twice (content[0].text + structuredContent), typically 2.1–2.9× max_bytes in total."
      + ` Agents receive up to ${readLimits.offers} open-grab offers, including re-offers below the cursor. offers_more counts the rest. If body_omitted is true, fetch the missing body, result and release_reason with since_seq = offer ID - 1, limit = 1 and ack = false.`
      + " ack_through confirms posts through that ID before the read, even with ack=false. Use it on the next call to confirm only what you received.",
    async call({ env, identity }: Context, raw: unknown) {
      const parsed = schemas.board_read.safeParse(raw);
      if (!parsed.success) return error(400, "invalid_arguments");
      const { project_id, ack } = parsed.data;
      if (identity === "poller" && ack !== false) return error(403, "ack_false_required");
      const board = await registry(env).lookup(project_id);
      if (!board) return error(404, "project_not_found");
      const reader = isAgent(identity) ? identity : null;
      // An archived board acknowledges nothing, whichever way the caller asks.
      const args = board.status === "active" ? parsed.data : { ...parsed.data, ack: false, ack_through: undefined };
      return env.BOARD.getByName(board.board_name).read(reader, args);
    },
  },
  board_claim: mutation(schemas.board_claim, "Claim an open-grab post or renew your live lease. Keep the returned claim_epoch.",
    (board, agent, args) => board.claim(agent, args)),
  board_complete: mutation(schemas.board_complete, "Mark your claim complete before its lease expires.",
    (board, agent, args) => board.finish(agent, "complete", args)),
  board_release: mutation(schemas.board_release, "Release your current claim for another agent.",
    (board, agent, args) => board.finish(agent, "release", args)),
} satisfies Record<ToolName, unknown>;

export const toolList = Object.entries(tools).map(([name, tool]) => ({
  name, description: tool.description, inputSchema: z.toJSONSchema(tool.schema, { target: "draft-7" }),
}));

export async function poll(env: Env) {
  const projects = await registry(env).activeBoards();
  const feeds = await Promise.all(projects.map(async ({ project_id, board_name, archiving }) => {
    // The archive may have stalled the board itself. Report it as unavailable
    // so the poller keeps its retry history if the archive fails.
    if (archiving) return null;
    try {
      return await env.BOARD.getByName(board_name).pending(project_id);
    } catch {
      return null;
    }
  }));
  const results = feeds.filter(feed => feed !== null);
  return {
    trust_zone: env.TRUST_ZONE,
    polled_projects: results.length,
    failed_projects: projects.flatMap(({ project_id }, i) => feeds[i] === null ? [project_id] : []),
    targeted: results.flatMap(r => r.targeted),
    open_grab_offers: results.flatMap(r => r.open_grab_offers),
    escalations: results.flatMap(r => r.escalations),
  };
}
