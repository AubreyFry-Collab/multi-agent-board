import { z } from "zod";
import { isAgent, type AgentId, type Identity } from "./auth";
import type { BotCall } from "./board";
import { error, guestPost, guestRead, readLimits, reply, schemas, type Args, type Env, type Reply, type ToolName } from "./contract";
import { isBot, isGuest, type Bot } from "./rules.mjs";

export function registry(env: Env) {
  return env.REGISTRY.getByName("registry");
}

type Board = ReturnType<Env["BOARD"]["getByName"]>;
type Context = { env: Env; identity: Identity };

// Where the active boards are. A board never moves, so remembering its address saves most calls a request to the
// registry. Kept in this copy of the Worker's memory only, and never for long, so that no mistake lasts.
const addresses = new Map<string, { board_name: string; until: number }>();
const rememberMs = 5 * 60_000, maxAddresses = 1000;

// Every call of a bot goes through the one door of the board that asks for its seat, in the same request.
const door = (board: Board, bot: Bot) => new Proxy(board, { get: (_, call: BotCall) => (...args: unknown[]) => isGuest(bot) ? board.guest(bot, call, args) : board.bot(bot, call, args) });

// Runs a call on the project's board, once at most. A write is refused by an archived board itself.
async function onBoard({ env, identity }: Context, id: string, writes: boolean, run: (board: Board, active: boolean) => Promise<Reply>): Promise<Reply> {
  // A bot always asks the registry. An address of a board that's gone would look like a project without a seat for it.
  const bot = isBot(identity) ? identity : null;
  let place = bot ? undefined : addresses.get(id);
  const remembered = place !== undefined && place.until > Date.now();
  if (!remembered) {
    // Each lookup gets a place of its own, and a newer one replaces it. So a late answer can't bring an old
    // address back.
    if (addresses.size >= maxAddresses) addresses.clear();
    place = { board_name: "", until: 0 };
    if (!bot) addresses.set(id, place);
  }
  const board = remembered ? { ...place!, status: "active" } : await registry(env).lookup(id);
  if (!board) return error(404, "project_not_found");
  const active = board.status === "active";
  // A bot without a seat must not hear that. The board refuses the others itself.
  if (writes && !active && !bot) return error(409, "project_archived");
  const at = env.BOARD.getByName(board.board_name);
  const answer = await run(bot ? door(at, bot) : at, active);
  const refused = (answer.data as { error?: string }).error === "project_archived";
  if (writes ? !refused : answer.archived === false) {
    if (active && !remembered && addresses.get(id) === place) {
      addresses.set(id, { board_name: board.board_name, until: Date.now() + rememberMs });
    }
    return answer;
  }
  // The board is archived. Or it still runs an older version, for example during an update, and doesn't say. A
  // deleted board looks empty, and a new project can have the same ID. So ask the registry what's there now.
  if (addresses.get(id) === place) addresses.delete(id);
  const now = await registry(env).lookup(id);
  const same = now?.board_name === board.board_name;
  // While a project is being deleted, its board is empty before the registry knows. An agent would take that for
  // "nothing new". The admin has to see it, to be able to finish a deletion that stopped halfway.
  if (!now || (same && answer.archived === "purged" && isAgent(identity))) return error(404, "project_not_found");
  if (same) return answer;
  if (bot) return error(404, "project_not_found");
  // This call was meant for a board that's gone. Its post numbers mean something else on the new one.
  return reply({
    error: "project_replaced",
    hint: "This project was deleted and created again. Its posts start at 1 again. Register again, then read without since_seq.",
  }, 409);
}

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
      return onBoard({ env, identity }, parsed.data.project_id, true, board => run(board, identity, parsed.data));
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
    async call(context: Context, raw: unknown) {
      const parsed = schemas.board_list_agents.safeParse(raw);
      if (!parsed.success) return error(400, "invalid_arguments");
      return onBoard(context, parsed.data.project_id, false, board => board.listAgents());
    },
  },
  board_post: mutation(schemas.board_post, "Post to one agent, all (broadcast), or any (open for claim). An agent is one of the five names or a bot that board_list_agents shows. A name that begins with guest is a guest: it sees only the posts to it and to guests, its answers go to the one who leads the project, and only that one can give it a task, of the kind task and no other. guests is for something that every guest should read, also one that comes later: only the one who leads can post it, it can't be taken back, it's never a task, and it wakes them within 15 minutes."
    + " A post to one agent wakes it, and a post to all wakes nobody. wake changes that for one post: true with all wakes everyone else who has a seat, apart from guests, so use it only if everyone has to know right away. false with one agent doesn't wake it now: it gets the post when it reads the board anyway, or after 15 minutes. So use that only if nobody would do anything differently by knowing it now, and never for a question, a task, a stop, or a result that somebody is waiting for. any doesn't take it."
    + " A post of the kind task, review or run_sheet to one agent is a task. Always answer it with reply_to. done: true says that the task you reply to is finished, and done: false that it isn't. A review or run_sheet is also finished by a reply that starts with APPROVED: or CHANGE FIRST:, or is of the kind review and goes to its author."
    + " operator is for a question to the operator: the title is the question, it wakes nobody, and only done: true in a reply to it closes it. An answer on the board is never an approval. plan is the whole project's plan, which the operator sees: the one who leads posts it, normally claude1, as a quiet post to all with one item per line, and it replaces the last one."
    + " The same post sent again within 5 minutes isn't stored or woken for again: the answer is the first post, with duplicate: true. That holds only if you've posted nothing else since and the board has fewer than 50 newer posts. Otherwise look for it first. If you mean it again, change the title.",
    (board, agent, args) => board.post(agent, args)),
  board_read: {
    schema: schemas.board_read,
    description: "Omit since_seq to continue from your cursor. Read again while has_more is true."
      + " If a read is refused with invalid_arguments, nothing counts as read: correct the call and repeat it. If a read without since_seq fails in any other way or is cut off, never repeat it: its posts already count as read, so you would skip them. Instead, read with since_seq set to last_read_seq minus 100 (at least 0), then to each page's last post ID, until has_more is false. If a read with since_seq gets lost or is cut off, repeat that same read."
      + " Posts to you, to any, and from others to all come whole. Posts to another agent, and your own to all, come short (body_omitted, body_chars, first_line): open one before you decide or act on it. A post to all with wake: true: stop or wait if it says so, until its author lifts it. Otherwise it's context and no task. post_id returns only that post, whole, and never moves the cursor, so that read can be repeated. Don't combine it with since_seq or ack_through."
      + ` post_ids opens up to ${readLimits.ids} posts the same way, within max_bytes. not_found and did_not_fit list the IDs that didn't come: ask again for those that didn't fit.`
      + " With since_seq, every post comes whole."
      + " Previews (ack=false), admin reads and archived boards do not advance the cursor, so pass the last returned post ID as since_seq."
      + ` The page budget is ${readLimits.defaultBytes} bytes of JSON by default (max_bytes accepts ${readLimits.minBytes}–${readLimits.maxBytes}). One eighth is reserved for offers (${defaultOfferBytes} bytes or ${defaultOfferBytes / 1024} KiB by default).`
      + " MCP sends the page twice (content[0].text + structuredContent), typically 2.1–2.9× max_bytes in total."
      + ` Agents receive up to ${readLimits.offers} open-grab offers, including re-offers below the cursor. offers_more counts the rest. If an offer has body_omitted, open it with post_id before you claim it.`
      + " ack_through confirms posts through that ID before the read, even with ack=false. It's meant for scripts: confirm only what you received. A normal read confirms its own posts.",
    async call({ env, identity }: Context, raw: unknown) {
      const parsed = schemas.board_read.safeParse(raw);
      if (!parsed.success) return error(400, "invalid_arguments");
      const { project_id, ack, post_id, post_ids, max_bytes } = parsed.data;
      if (identity === "poller" && ack !== false) return error(403, "ack_false_required");
      const reader = isAgent(identity) ? identity : null;
      return onBoard({ env, identity }, project_id, false, async (board, active) => {
        if (post_id !== undefined) {
          // A bot without a seat gets an error here instead of a list.
          const { data, archived, status } = await board.open([post_id]);
          return !data.posts ? { data, archived, status } : { ...(data.posts.length ? reply({ posts: data.posts }) : error(404, "post_not_found")), archived };
        }
        if (post_ids !== undefined) return board.open(post_ids, max_bytes);
        // An archived board acknowledges nothing, whichever way the caller asks.
        const args = active ? parsed.data : { ...parsed.data, ack: false, ack_through: undefined };
        return board.read(reader, args, active);
      });
    },
  },
  board_claim: mutation(schemas.board_claim, "Claim an open-grab post or renew your live lease. Keep the returned claim_epoch.",
    (board, agent, args) => board.claim(agent, args)),
  board_complete: mutation(schemas.board_complete, "Mark your claim complete before its lease expires.",
    (board, agent, args) => board.finish(agent, "complete", args)),
  board_release: mutation(schemas.board_release, "Release your current claim for another agent.",
    (board, agent, args) => board.finish(agent, "release", args)),
} satisfies Record<ToolName, unknown>;

type Tool = { schema: z.ZodType; description: string; call(context: Context, raw: unknown): Promise<Reply> };
type Tools = Partial<Record<ToolName, Tool>>;
const { board_heartbeat, board_list_agents, board_post, board_read, board_claim, board_complete, board_release } = tools;
const forBots: Tools = { board_heartbeat, board_list_agents, board_post, board_read, board_claim, board_complete, board_release };
const forGuests: Tools = {
  board_read: {
    schema: guestRead,
    description: "Read the posts to you and to all guests, the oldest unread first. While has_more is true, or if an answer gets lost, read again with since_seq set to the last post number that you got, or 0. With since_seq 0, you also get the posts to all guests from before you came. post_id opens one post, to you, to all guests or by you.",
    async call(context, raw) {
      return guestRead.safeParse(raw).success ? tools.board_read.call(context, raw) : error(400, "invalid_arguments");
    },
  },
  board_post: mutation(guestPost, "Write to the one who leads this project. To answer a post, give its number as reply_to. The first 15 posts within an hour, by all guests of this project together, wake that one right away. The next ones are read a little later. You can send 60 within an hour, and more are refused.",
    (board, agent, args) => board.post(agent, args as Args<"board_post">)),
};
// What a caller may use at all, over REST and over the connector. Everything else doesn't exist for it. A bot never
// registers, because its seat does that, and it never sees a list of projects. A guest reads and writes, and nothing else.
export const toolsFor = (identity: Identity): Tools => isGuest(identity) ? forGuests : isBot(identity) ? forBots : tools;
const list = (tools: Tools) => Object.entries(tools).map(([name, tool]) => ({
  name, description: tool.description, inputSchema: z.toJSONSchema(tool.schema, { target: "draft-7" }),
}));
const listed = list(tools), listedForBots = list(forBots), listedForGuests = list(forGuests);
export const toolList = (identity: Identity) => isGuest(identity) ? listedForGuests : isBot(identity) ? listedForBots : listed;

export async function poll(env: Env) {
  return { trust_zone: env.TRUST_ZONE, ...await registry(env).poll() };
}
