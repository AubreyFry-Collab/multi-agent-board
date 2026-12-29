import { authenticate, bearerToken, isAgent, type Identity } from "./auth";
import { error, forceReleaseSchema, projectSchema, reply, type Env, type Reply } from "./contract";
import { mcp } from "./mcp";
import { validZone } from "./rules.mjs";
import { caller, throttle } from "./throttle";
import { poll, registry, tools } from "./tools";

export { ProjectBoard } from "./board";
export { ProjectRegistry } from "./registry";

const maxBodyBytes = 256 * 1024;

async function boundedText(req: Request) {
  if (Number(req.headers.get("content-length")) > maxBodyBytes) return null;
  if (!req.body) return "";
  // Enforce the same byte limit for streamed bodies with no Content-Length.
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of req.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBodyBytes) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function body(text: string): Record<string, unknown> | null {
  if (!text) return {};
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function readParams(url: URL) {
  const args: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(args, key)) return null;
    if (key === "ack" && (value === "true" || value === "false")) args.ack = value === "true";
    else if ((key === "since_seq" || key === "limit" || key === "post_id") && /^\d+$/.test(value)) args[key] = Number(value);
    else if (key === "post_ids" && /^\d+(,\d+)*$/.test(value)) args.post_ids = value.split(",").map(Number);
    // Any plain number reaches the schema, which rejects a fraction or a value out of
    // range with the same invalid_arguments error that MCP callers get.
    else if ((key === "max_bytes" || key === "ack_through") && /^-?\d+(\.\d+)?$/.test(value)) args[key] = Number(value);
    else return null;
  }
  return args;
}

async function rest(method: string, url: URL, text: string, env: Env, identity: Identity): Promise<Reply> {
  const { pathname } = url;
  const context = { env, identity };
  const forbidden = error(403, "forbidden");
  const missing = error(404, "not_found");
  if (pathname === "/api/zone" && method === "GET") {
    return reply({ trust_zone: env.TRUST_ZONE });
  }
  if (pathname === "/api/poll" && method === "GET") {
    return isAgent(identity) ? forbidden : reply(await poll(env));
  }
  if (pathname === "/api/overview" && method === "GET") {
    if (identity === "poller") return forbidden;
    return reply({ trust_zone: env.TRUST_ZONE, now: Date.now(), projects: await registry(env).overview() });
  }
  if (pathname === "/api/projects") {
    if (method === "GET") return tools.board_list_projects.call(context, {});
    if (method !== "POST") return notAllowed("GET, POST");
    if (identity !== "admin") return forbidden;
    const parsed = projectSchema.safeParse(body(text));
    return parsed.success ? registry(env).create(parsed.data) : error(400, "invalid_project");
  }

  const match = projectRoute.exec(pathname);
  if (!match) return missing;
  const [, project_id, path] = match;
  if (path === undefined || path === "archive") {
    if (method !== (path === "archive" ? "POST" : "DELETE")) return missing;
    if (identity !== "admin") return forbidden;
    const id = projectId.safeParse(project_id);
    if (!id.success) return error(404, "project_not_found");
    if (path === "archive") return registry(env).archive(id.data);

    const { searchParams } = url;
    const confirm = searchParams.get("confirm");
    if (searchParams.size === 1 && confirm === id.data) return registry(env).deleteProject(id.data);
    // deleteProject checks existence on a confirmed request. Keep 404 first on bad queries too.
    if (!await registry(env).lookup(id.data)) return error(404, "project_not_found");
    if (searchParams.size === 0) return error(400, "confirmation_required");
    if (searchParams.size !== 1 || confirm === null) return error(400, "invalid_query");
    return error(400, "confirm_mismatch");
  }
  if (method === "GET") {
    if (path === "agents") return tools.board_list_agents.call(context, { project_id });
    if (path === "posts") {
      const params = readParams(url);
      if (!params) return error(400, "invalid_query");
      return tools.board_read.call(context, { ...params, project_id });
    }
    return missing;
  }
  if (method !== "POST") {
    return path === "agents" || path === "posts" ? notAllowed("GET, POST") : missing;
  }
  const force = /^posts\/(\d+)\/force-release$/.exec(path);
  if (force ? identity !== "admin" : !isAgent(identity)) return forbidden;
  const data = body(text);
  if (!data || "project_id" in data || "post_id" in data) return error(400, "invalid_body");
  const args = { ...data, project_id };
  if (force) {
    const parsed = forceReleaseSchema.safeParse({ ...args, post_id: Number(force[1]) });
    if (!parsed.success) return error(400, "invalid_arguments");
    const { project_id: id, post_id, claim_epoch, reason } = parsed.data;
    const board = await registry(env).lookup(id);
    if (!board) return error(404, "project_not_found");
    if (board.status !== "active") return error(409, "project_archived");
    return env.BOARD.getByName(board.board_name).forceRelease(post_id, claim_epoch, reason);
  }
  if (path === "agents") return tools.board_register.call(context, args);
  if (path === "agents/heartbeat") return tools.board_heartbeat.call(context, args);
  if (path === "posts") return tools.board_post.call(context, args);
  const action = /^posts\/(\d+)\/(claim|complete|release)$/.exec(path);
  if (!action) return missing;
  const tool = tools[`board_${action[2]}` as "board_claim" | "board_complete" | "board_release"];
  return tool.call(context, { ...args, post_id: Number(action[1]) });
}

const viewerRoutes = new Set(["/api/zone", "/api/overview"]);
const projectId = projectSchema.shape.project_id;
const projectRoute = /^\/api\/projects\/([^/]+)(?:\/(.+))?$/;

function notAllowed(allow: string): Reply {
  return { data: { error: "method_not_allowed" }, status: 405, allow };
}

// Methods a known REST path accepts, or null when the path itself is unknown.
function allowedMethods(pathname: string): string | null {
  if (pathname === "/api/zone" || pathname === "/api/poll" || pathname === "/api/overview") return "GET";
  if (pathname === "/api/projects") return "GET, POST";
  const match = projectRoute.exec(pathname);
  if (!match) return null;
  const path = match[2];
  if (path === undefined) return "DELETE";
  if (path === "agents" || path === "posts") return "GET, POST";
  if (path === "archive" || path === "agents/heartbeat"
    || /^posts\/\d+\/(claim|complete|release|force-release)$/.test(path)) return "POST";
  return null;
}

async function handle(req: Request, env: Env) {
  const url = new URL(req.url);
  if (url.pathname === "/health" && req.method === "GET") {
    return await throttle("health", caller(req), env) ?? Response.json({ ok: true });
  }
  // Fail closed when deployed without a named environment (the default config has no TRUST_ZONE).
  if (!validZone(env.TRUST_ZONE)) return Response.json({ error: "zone_misconfigured" }, { status: 503 });
  const bearer = bearerToken(req);
  if (!bearer) {
    const limited = await throttle("failed", caller(req), env);
    if (limited) return limited;
  }
  const identity = await authenticate(bearer, env);
  if (identity instanceof Response) {
    // A syntactically valid credential can only be charged after verification.
    if (bearer && identity.status === 401) return await throttle("failed", caller(req), env) ?? identity;
    return identity;
  }
  // Before anything else reads the request: this key opens two routes, and no others.
  if (identity === "viewer") {
    const limited = await throttle("viewer", identity, env);
    if (limited) return limited;
    if (req.method !== "GET" || !viewerRoutes.has(url.pathname)) return Response.json({ error: "forbidden" }, { status: 403 });
  }
  if (isAgent(identity)) {
    const limited = await throttle("seat", identity, env);
    if (limited) return limited;
  }
  if (identity === "poller" && (req.method !== "GET" || url.pathname === "/mcp")) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const text = await boundedText(req);
  if (text === null) return Response.json({ error: "body_too_large" }, { status: 413 });
  if (url.pathname === "/mcp") {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    return mcp(text, env, identity);
  }
  const { data, status, allow } = await rest(req.method, url, text, env, identity);
  if (status === 404 && "error" in data && data.error === "not_found") {
    const allowed = allowedMethods(url.pathname);
    if (allowed && !allowed.split(", ").includes(req.method)) {
      return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: allowed } });
    }
  }
  return Response.json(data, { status, headers: allow ? { allow } : undefined });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const response = await handle(req, env);
      response.headers.set("cache-control", "no-store");
      return response;
    } catch {
      return Response.json({ error: "internal_error" }, {
        status: 500, headers: { "cache-control": "no-store" },
      });
    }
  },
} satisfies ExportedHandler<Env>;
