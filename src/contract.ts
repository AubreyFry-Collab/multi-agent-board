import { z } from "zod";
import type { Secrets } from "./auth";
import type { ProjectBoard } from "./board";
import type { ProjectRegistry } from "./registry";
import { AGENT_IDS, PROJECT_ID } from "./rules.mjs";

export interface Env extends Secrets {
  REGISTRY: DurableObjectNamespace<ProjectRegistry>;
  BOARD: DurableObjectNamespace<ProjectBoard>;
  AUTH_FAILURES: RateLimit;
  TRUST_ZONE: string;
  OFFER_WINDOW_SECONDS?: string;
  AGENT_STALE_SECONDS?: string;
}

const project_id = z.string().regex(PROJECT_ID);
const post_id = z.int().positive();
const claim_epoch = z.int();
const status = z.enum(["idle", "busy", "offline"]).optional();
const session_id = z.string().max(200).optional();
const text = z.string().max(16_384);
// board_read budgets UTF-8 JSON. Omitting max_bytes uses defaultBytes (20 KiB).
// The 256 KiB maximum keeps a full MCP result under 1 MiB even when escaping
// doubles the JSON text sent alongside the structured content.
// How much the overview carries. Only two texts leave a board, and both are written for the overview: the
// question to the operator, and the plan. Of every other post, it has at most the title.
export const overviewLimits = {
  questions: 20, open: 100, finished: 50, finishedMs: 7 * 24 * 60 * 60_000, counted: 200,
  question: 600, planLines: 10, planLine: 200,
};
export const readLimits = { minBytes: 4 * 1024, defaultBytes: 20 * 1024, maxBytes: 256 * 1024, offers: 20, ids: 20 };

// A session whose tool list is older than an argument doesn't know its type and sends it
// as text. The JSON schema in tools/list still shows the plain types.
const asNumber = (value: unknown) => typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
function asList(value: unknown) {
  if (typeof value !== "string") return value;
  try {
    return [JSON.parse(value)].flat();
  } catch {
    return value.split(",").map(id => id.trim());
  }
}
const openId = z.preprocess(asNumber, post_id);
const asBoolean = (value: unknown) => value === "true" ? true : value === "false" ? false : value;

export const forceReleaseSchema = z.strictObject({
  project_id, post_id, claim_epoch: claim_epoch.optional(), reason: text.optional(),
});

export const projectSchema = z.strictObject({
  project_id,
  name: z.string().max(200).optional(),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  description: text.optional(),
});
export type Project = z.infer<typeof projectSchema>;

// Shared by REST, tools/call and the JSON schemas advertised in tools/list.
export const schemas = {
  board_list_projects: z.strictObject({}),
  board_register: z.strictObject({
    project_id, harness: z.enum(["claude", "codex", "cursor", "cos"]),
    session_id, account: z.enum(["1", "2"]).optional(), status,
    capabilities: z.array(z.string().max(100)).max(64).optional(),
    replace: z.boolean().optional(),
  }),
  board_heartbeat: z.strictObject({ project_id, status, session_id }),
  board_list_agents: z.strictObject({ project_id }),
  board_post: z.strictObject({
    project_id, to: z.enum([...AGENT_IDS, "any", "all", "operator"]),
    body: text.min(1).regex(/\S/), title: z.string().max(300).optional(),
    kind: z.enum(["note", "task", "review", "run_sheet", "status", "plan"]).optional(),
    reply_to: post_id.optional(), wake: z.preprocess(asBoolean, z.boolean()).optional(),
    done: z.preprocess(asBoolean, z.boolean()).optional(),
  }),
  board_read: z.strictObject({
    project_id, since_seq: z.int().nonnegative().optional(),
    limit: z.int().min(1).max(100).optional(), ack: z.boolean().optional(),
    max_bytes: z.int().min(readLimits.minBytes).max(readLimits.maxBytes).optional().meta({ default: readLimits.defaultBytes }),
    ack_through: post_id.optional(),
    post_id: openId.optional(),
    post_ids: z.preprocess(asList, z.array(openId).min(1).max(readLimits.ids)).optional(),
  }).refine(args => (args.post_id === undefined && args.post_ids === undefined)
    || (args.since_seq === undefined && args.ack_through === undefined
      && (args.post_id === undefined || args.post_ids === undefined))),
  board_claim: z.strictObject({
    project_id, post_id, lease_seconds: z.int().min(30).max(3600).optional(),
  }),
  board_complete: z.strictObject({ project_id, post_id, claim_epoch, result: text.optional() }),
  board_release: z.strictObject({ project_id, post_id, claim_epoch, reason: text.optional() }),
};
export type ToolName = keyof typeof schemas;
export type Args<N extends ToolName> = z.infer<typeof schemas[N]>;

// What a board may tell its zone. The board names these fields one by one, and the registry keeps nothing
// else, so a field that somebody adds to a post later can't slip through.
const time = z.int().nullable();
const taskFields = { id: z.int(), title: z.string().nullable(), from: z.string(), created_at: z.int(), part_of: z.int().nullable() };
const closed = { closed_at: z.int(), closed_by: z.string().nullable(), closed_in: z.int().nullable() };
export const overviewSchema = z.object({
  agents: z.array(z.object({
    agent_id: z.string(), status: z.string().nullable(), since: time, heartbeat_at: time, acted_at: time,
  })),
  questions: z.array(z.object({ ...taskFields, text: z.string() })),
  questions_total: z.int(),
  open: z.array(z.object({
    ...taskFields, kind: z.string(), to: z.string(), status: z.enum(["open", "claimed", "answered"]), started: z.boolean(),
    claimed_by: z.string().nullable(), lease_expires_at: time, news_at: z.int(),
  })),
  open_total: z.int(),
  answered_total: z.int(),
  finished: z.array(z.object({
    ...taskFields, kind: z.string(), to: z.string(), ...closed, verdict: z.enum(["approved", "change_first"]).nullable(),
  })),
  questions_closed: z.array(z.object({ ...taskFields, ...closed })),
  plan: z.object({ id: z.int(), from: z.string(), created_at: z.int(), lines: z.array(z.string()), lines_total: z.int() }).nullable(),
});
export type Overview = z.infer<typeof overviewSchema>;

// What a board would say to the poll: whom to wake, until when that holds if nobody does anything, and the
// board's own count of changes that it belongs to. A later version that means something else gets another v.
const target = {
  project_id: z.string(), agent_id: z.string(), max_post_seq: z.int().positive(), harness: z.string(),
  account: z.string().nullable(), session_id: z.string().nullable(), status: z.string().nullable(), updated_at: time,
};
const list = <K extends string>(kind: K) => z.array(z.object({ kind: z.literal(kind), ...target, post_id: z.int().positive(), rotation: z.int() }));
export const wakesSchema = z.object({
  v: z.literal(1), revision: z.int().nonnegative(), at: z.int(), changes_at: time,
  targeted: z.array(z.object({ kind: z.literal("targeted"), ...target, last_read_seq: z.int().nonnegative() })),
  open_grab_offers: list("open_grab_offer"), escalations: list("escalation"),
});
export type Wakes = z.infer<typeof wakesSchema>;

// Neither a board nor the registry waits for the other one forever.
export function inTime<T>(answer: Promise<T>) {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(fail, 5000, new Error("timeout")); });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

export function reply<T extends object>(data: T, status = 200) {
  return { data, status };
}
export const error = (status: number, error: string) => reply({ error }, status);
// archived is only for the Worker and never leaves it. A read says with it if its board is still active.
export type Reply = ReturnType<typeof reply> & { allow?: string; archived?: boolean | "purged" };
