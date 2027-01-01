#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { AGENT_IDS, isBot, isGuest, RECIPIENTS, validProject, validZone } from "../src/rules.mjs";
import { loadPrivateConfig } from "./private-config.mjs";
import { retryDelayMs } from "./retry-after.mjs";

const VALID_STATUS = new Set(["idle", "busy", "offline"]);
const VALID_TO = new Set(RECIPIENTS);
const VALID_KIND = new Set(["note", "task", "review", "run_sheet", "status", "plan"]);
const VALID_TOKEN = /^[!-~]+$/;

export function parseEnvText(text) {
  const vars = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf("=");
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    let value = cleaned.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

export function validateBoardUrl(address, allowLocal = false) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error("invalid_board_url");
  }
  const isLocal = allowLocal
    && url.protocol === "http:"
    && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if ((!isLocal && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("invalid_board_url");
  }
  if (url.origin !== String(address).replace(/\/$/, "")) {
    throw new Error("invalid_board_url");
  }
  return url.origin;
}

// Zone files default to the private config's folder, else $XDG_CONFIG_HOME/agent-board,
// else $HOME/.config/agent-board.
export function defaultConfigDir(env = process.env) {
  const { config_dir } = loadPrivateConfig(env);
  if (config_dir) return config_dir;
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) return join(env.XDG_CONFIG_HOME, "agent-board");
  if (env.HOME && isAbsolute(env.HOME)) return join(env.HOME, ".config", "agent-board");
  throw new Error("config_dir_unknown");
}

// Only the admin token gives a bot a seat or takes it away. If the zone has a file, the token has to be in there, so that
// another zone's token never goes to this one.
export function loadConfig({ zone, envFile, env = process.env, readFile = readFileSync, configDir, admin = false } = {}) {
  let fileVars = {};
  let pathToLoad = envFile;
  if (!pathToLoad && zone) {
    if (!validZone(zone)) throw new Error("invalid_zone");
    const dir = configDir ?? env.BOARD_CONFIG_DIR ?? defaultConfigDir(env);
    pathToLoad = join(dir, `${zone}.env`);
  } else if (!pathToLoad && env.BOARD_ENV_FILE) {
    pathToLoad = env.BOARD_ENV_FILE;
  }
  if (pathToLoad) {
    try {
      fileVars = parseEnvText(readFile(pathToLoad, "utf8"));
    } catch {
      throw new Error("env_file_unreadable");
    }
  }
  const boardUrl = fileVars.BOARD_URL ?? env.BOARD_URL;
  const token = admin ? (pathToLoad ? fileVars : env).TOKEN_ADMIN : fileVars.TOKEN_COS ?? env.TOKEN_COS;
  const allowLocal = (fileVars.ALLOW_INSECURE_LOCALHOST ?? env.ALLOW_INSECURE_LOCALHOST) === "1";
  if (!boardUrl) throw new Error("missing_board_url");
  const origin = validateBoardUrl(boardUrl, allowLocal);
  if (!token) throw new Error(admin ? "missing_admin_token" : "missing_cos_token");
  if (!VALID_TOKEN.test(token) || token.includes(",")) throw new Error(admin ? "invalid_admin_token" : "invalid_cos_token");
  return { origin, token };
}

function requireValue(argv, index, flag) {
  if (index + 1 >= argv.length) throw new Error(`missing_value:${flag}`);
  return argv[index + 1];
}

function parseNonNegInt(raw, code) {
  if (!/^\d+$/.test(raw)) throw new Error(code);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(code);
  return value;
}

function parsePosInt(raw, code) {
  const value = parseNonNegInt(raw, code);
  if (value < 1) throw new Error(code);
  return value;
}

export function parseArgs(argv) {
  let zone;
  let envFile;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--zone") {
      zone = requireValue(argv, i, arg);
      i++;
    } else if (arg === "--env-file") {
      envFile = requireValue(argv, i, arg);
      i++;
    } else {
      rest.push(arg);
    }
  }
  if (rest.length === 0 || rest[0] === "-h" || rest[0] === "--help") {
    return { command: "help", zone, envFile };
  }
  const [command, ...args] = rest;
  switch (command) {
    case "zone":
    case "overview":
    case "projects": {
      if (args.length > 0) throw new Error("unexpected_arguments");
      return { command, zone, envFile };
    }
    case "agents": {
      if (args.length !== 1) throw new Error("missing_project_id");
      const project_id = args[0];
      if (!validProject(project_id)) throw new Error("invalid_project_id");
      return { command, project_id, zone, envFile };
    }
    case "seat": {
      const [project_id, flag, bot, ...more] = args;
      if (!project_id) throw new Error("missing_project_id");
      if (!validProject(project_id)) throw new Error("invalid_project_id");
      if (!["--add", "--remove", "--lead"].includes(flag)) throw new Error("unknown_flag");
      const lead = flag === "--lead";
      if (lead ? !AGENT_IDS.includes(bot) && (!isBot(bot) || isGuest(bot)) : !isBot(bot)) throw new Error("invalid_bot");
      const remove = flag === "--remove", force = remove && more[0] === "--leave-tasks-open";
      if (more.length > Number(force)) throw new Error("unexpected_arguments");
      return { command, project_id, bot, remove, force, lead, zone, envFile };
    }
    case "seats": {
      if (args.length !== 1 || !isBot(args[0])) throw new Error("invalid_bot");
      return { command, bot: args[0], zone, envFile };
    }
    case "read": {
      if (args.length < 1) throw new Error("missing_project_id");
      const project_id = args[0];
      if (!validProject(project_id)) throw new Error("invalid_project_id");
      let since_seq;
      let limit;
      let max_bytes;
      let ack;
      let post_id;
      for (let i = 1; i < args.length; i++) {
        const flag = args[i];
        if (flag === "--since-seq") {
          since_seq = parseNonNegInt(requireValue(args, i, flag), "invalid_since_seq");
          i++;
        } else if (flag === "--limit") {
          limit = parsePosInt(requireValue(args, i, flag), "invalid_limit");
          if (limit > 100) throw new Error("invalid_limit");
          i++;
        } else if (flag === "--max-bytes") {
          max_bytes = parsePosInt(requireValue(args, i, flag), "invalid_max_bytes");
          i++;
        } else if (flag === "--no-ack" || flag === "--ack=false") {
          ack = false;
        } else if (flag === "--post") {
          post_id = parsePosInt(requireValue(args, i, flag), "invalid_post_id");
          i++;
        } else {
          throw new Error("unknown_flag");
        }
      }
      if (post_id !== undefined) {
        if (args.length !== 3) throw new Error("unexpected_arguments");
        return { command, project_id, post_id, ack: false, zone, envFile };
      }
      return { command, project_id, since_seq, limit, max_bytes, ack, zone, envFile };
    }
    case "post": {
      if (args.length < 1) throw new Error("missing_project_id");
      const project_id = args[0];
      if (!validProject(project_id)) throw new Error("invalid_project_id");
      let to;
      let body;
      let bodyFile;
      let title;
      let kind;
      let reply_to;
      let wake;
      let done;
      for (let i = 1; i < args.length; i++) {
        const flag = args[i];
        if (flag === "--to") {
          to = requireValue(args, i, flag);
          i++;
        } else if (flag === "--body") {
          body = requireValue(args, i, flag);
          i++;
        } else if (flag === "--body-file") {
          bodyFile = requireValue(args, i, flag);
          i++;
        } else if (flag === "--title") {
          title = requireValue(args, i, flag);
          i++;
        } else if (flag === "--kind") {
          kind = requireValue(args, i, flag);
          i++;
        } else if (flag === "--reply-to") {
          reply_to = parsePosInt(requireValue(args, i, flag), "invalid_reply_to");
          i++;
        } else if (flag === "--wake" || flag === "--no-wake") {
          wake = flag === "--wake";
        } else if (flag === "--done" || flag === "--not-done") {
          done = flag === "--done";
        } else {
          throw new Error("unknown_flag");
        }
      }
      if (!to || !(VALID_TO.has(to) || isBot(to))) throw new Error("invalid_to");
      if (body !== undefined && bodyFile !== undefined) throw new Error("conflicting_body_flags");
      if (body === undefined && bodyFile === undefined) throw new Error("missing_body");
      if (kind !== undefined && !VALID_KIND.has(kind)) throw new Error("invalid_kind");
      return { command, project_id, to, body, bodyFile, title, kind, reply_to, wake, done, zone, envFile };
    }
    case "register": {
      if (args.length < 1) throw new Error("missing_project_id");
      const project_id = args[0];
      if (!validProject(project_id)) throw new Error("invalid_project_id");
      let status = "idle";
      let replace = false;
      for (let i = 1; i < args.length; i++) {
        const flag = args[i];
        if (flag === "--status") {
          status = requireValue(args, i, flag);
          i++;
        } else if (flag === "--replace") {
          replace = true;
        } else {
          throw new Error("unknown_flag");
        }
      }
      if (!VALID_STATUS.has(status)) throw new Error("invalid_status");
      return { command, project_id, status, replace, zone, envFile };
    }
    case "heartbeat": {
      if (args.length < 1) throw new Error("missing_project_id");
      const project_id = args[0];
      if (!validProject(project_id)) throw new Error("invalid_project_id");
      let status;
      for (let i = 1; i < args.length; i++) {
        const flag = args[i];
        if (flag === "--status") {
          status = requireValue(args, i, flag);
          i++;
        } else {
          throw new Error("unknown_flag");
        }
      }
      if (!status || !VALID_STATUS.has(status)) throw new Error("invalid_status");
      return { command, project_id, status, zone, envFile };
    }
    default:
      throw new Error("unknown_command");
  }
}

export function buildRequest(parsed, { origin, token, readFile = readFileSync }) {
  const headers = { authorization: `Bearer ${token}` };
  const base = `/api/projects`;
  switch (parsed.command) {
    case "zone":
      return { method: "GET", url: new URL("/api/zone", origin).href, headers };
    case "overview":
      return { method: "GET", url: new URL("/api/overview", origin).href, headers };
    case "projects":
      return { method: "GET", url: new URL(base, origin).href, headers };
    case "agents":
      return { method: "GET", url: new URL(`${base}/${encodeURIComponent(parsed.project_id)}/agents`, origin).href, headers };
    case "seat":
      return {
        method: "POST",
        url: new URL(`${base}/${encodeURIComponent(parsed.project_id)}/seats`, origin).href,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ agent_id: parsed.bot, ...(parsed.remove && { remove: true }), ...(parsed.force && { force: true }), ...(parsed.lead && { lead: true }) }),
      };
    case "read": {
      const url = new URL(`${base}/${encodeURIComponent(parsed.project_id)}/posts`, origin);
      if (parsed.post_id !== undefined) url.searchParams.set("post_id", String(parsed.post_id));
      if (parsed.since_seq !== undefined) url.searchParams.set("since_seq", String(parsed.since_seq));
      if (parsed.limit !== undefined) url.searchParams.set("limit", String(parsed.limit));
      if (parsed.max_bytes !== undefined) url.searchParams.set("max_bytes", String(parsed.max_bytes));
      if (parsed.ack === false) url.searchParams.set("ack", "false");
      return { method: "GET", url: url.href, headers };
    }
    case "post": {
      let bodyText = parsed.body;
      if (parsed.bodyFile !== undefined) {
        try {
          bodyText = readFile(parsed.bodyFile, "utf8");
        } catch {
          throw new Error("body_file_unreadable");
        }
      }
      if (!bodyText || !/\S/.test(bodyText)) throw new Error("empty_body");
      const payload = {
        to: parsed.to,
        body: bodyText,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        ...(parsed.reply_to !== undefined ? { reply_to: parsed.reply_to } : {}),
        ...(parsed.wake !== undefined ? { wake: parsed.wake } : {}),
        ...(parsed.done !== undefined ? { done: parsed.done } : {}),
      };
      return {
        method: "POST",
        url: new URL(`${base}/${encodeURIComponent(parsed.project_id)}/posts`, origin).href,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(payload),
      };
    }
    case "register": {
      const payload = {
        harness: "cos",
        status: parsed.status,
        ...(parsed.replace ? { replace: true } : {}),
      };
      return {
        method: "POST",
        url: new URL(`${base}/${encodeURIComponent(parsed.project_id)}/agents`, origin).href,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(payload),
      };
    }
    case "heartbeat":
      return {
        method: "POST",
        url: new URL(`${base}/${encodeURIComponent(parsed.project_id)}/agents/heartbeat`, origin).href,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ status: parsed.status }),
      };
    default:
      throw new Error("unknown_command");
  }
}

const SAFE_ERROR_CODES = new Set([
  "invalid_zone", "private_config_invalid", "config_dir_unknown", "env_file_unreadable", "missing_board_url", "invalid_board_url",
  "missing_cos_token", "invalid_cos_token", "missing_admin_token", "invalid_admin_token", "invalid_bot", "open_tasks", "unexpected_arguments", "missing_project_id",
  "invalid_project_id", "invalid_since_seq", "invalid_limit", "invalid_max_bytes", "invalid_post_id", "post_not_found", "unknown_flag", "invalid_to",
  "conflicting_body_flags", "missing_body", "invalid_kind", "invalid_reply_to",
  "invalid_status", "unknown_command", "body_file_unreadable", "empty_body",
  "request_failed", "invalid_response", "http_error", "zone_mismatch",
]);

export function formatSafeError(error) {
  const raw = typeof error?.message === "string" ? error.message : "";
  const code = SAFE_ERROR_CODES.has(raw) || raw.startsWith("missing_value:") ? raw : "unexpected_error";
  const status = Number.isInteger(error?.status) && error.status >= 100 && error.status < 600
    ? error.status : undefined;
  const apiError = typeof error?.apiError === "string" && /^[a-z0-9_]+$/.test(error.apiError)
    ? error.apiError : undefined;
  return JSON.stringify({
    error: code,
    ...(status !== undefined ? { status } : {}),
    ...(apiError !== undefined ? { api_error: apiError } : {}),
  });
}

const COMMANDS = {
  zone: ["zone"],
  projects: ["projects"],
  overview: ["overview"],
  agents: ["agents <project_id>"],
  seat: [
    "seat <project_id> --add <bot>",
    "seat <project_id> --remove <bot> [--leave-tasks-open]",
    "seat <project_id> --lead <agent>",
  ],
  seats: ["seats <bot>"],
  read: [
    "read <project_id> [--since-seq N] [--limit N] [--max-bytes N] [--no-ack | --ack=false]",
    "read <project_id> --post N",
  ],
  post: ["post <project_id> --to <target> (--body TEXT | --body-file PATH) [--title TEXT] [--kind KIND] [--reply-to N] [--wake | --no-wake] [--done | --not-done]"],
  register: ["register <project_id> [--status idle|busy|offline] [--replace]"],
  heartbeat: ["heartbeat <project_id> --status <idle|busy|offline>"],
};
const GLOBAL_USAGE = "cos-board.mjs [--zone <zone> | --env-file <path>] <command> ...";
const USAGE = [
  "Usage: " + GLOBAL_USAGE,
  "Commands:",
  ...Object.values(COMMANDS).flat().map(line => "  " + line),
].join("\n");

// How to call the command that was refused. Never repeats what was typed.
function usageFor(argv, code) {
  const command = code !== "unknown_command"
    && argv.find((arg, i) => Object.hasOwn(COMMANDS, arg) && !["--zone", "--env-file"].includes(argv[i - 1]));
  return [GLOBAL_USAGE, ...(command ? COMMANDS[command] : Object.values(COMMANDS).flat())];
}

export async function runCli(argv, {
  env = process.env,
  fetchImpl = fetch,
  wait = sleep,
  readFile = readFileSync,
  configDir,
  stdout = text => process.stdout.write(text + "\n"),
  stderr = text => process.stderr.write(text + "\n"),
} = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr(JSON.stringify({ ...JSON.parse(formatSafeError(error)), usage: usageFor(argv, error.message) }));
    return 1;
  }
  try {
    if (parsed.command === "help") {
      stdout(USAGE);
      return 0;
    }
    const config = loadConfig({ zone: parsed.zone, envFile: parsed.envFile, env, readFile, configDir, admin: parsed.command === "seat" });
    // Where a bot sits, also in archived projects. Its key and its address can go only when there's nothing left.
    if (parsed.command === "seats") {
      const { projects } = await call({ command: "projects" }, config), seats = [], guest = "guest" + parsed.bot, visits = [];
      if (!Array.isArray(projects)) throw new Error("invalid_response");
      for (const { project_id, status } of projects) {
        const { agents } = await call({ command: "agents", project_id }, config);
        if (!Array.isArray(agents)) throw new Error("invalid_response");
        if (agents.some(agent => agent.agent_id === parsed.bot)) seats.push({ project_id, status });
        if (agents.some(agent => agent.agent_id === guest)) visits.push({ project_id, status });
      }
      // As a guest, the same bot has another key, so somebody has to think of both.
      stdout(JSON.stringify({ bot: parsed.bot, seats, ...(visits.length && { guest, guest_seats: visits }) }, null, 2));
      return 0;
    }
    stdout(JSON.stringify(await call(parsed, config), null, 2));
    return 0;
  } catch (error) {
    if (error.tasks) stdout(JSON.stringify({ open_tasks: error.tasks }, null, 2));
    stderr(formatSafeError(error));
    return 1;
  }

  // One request, and its answer.
  async function call(parsed, config) {
    let req = buildRequest(parsed, { ...config, readFile });
    // Default reads advance the cursor. Replay those and POSTs only for the
    // board limiter's rejection, issued before any operation can run.
    const readOnly = req.method === "GET" && (parsed.command !== "read" || parsed.ack === false);
    // At most one rate-limit retry and one fallback to the older query, in either order.
    let response, data, retried = false, legacy = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetchImpl(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new Error("request_failed");
      }
      const retry = !retried && response.status === 429;
      if (retry && readOnly) {
        await response.body?.cancel().catch(() => {});
      } else {
        try {
          data = await response.json();
        } catch {
          throw Object.assign(new Error("invalid_response"), { status: response.status });
        }
        // A feed preview can consume a release notice. Use it only on boards
        // that predate post_id, and still check the returned ID below.
        if (!legacy && parsed.post_id !== undefined && response.status === 400 && data?.error === "invalid_query") {
          legacy = true;
          req = buildRequest({ ...parsed, post_id: undefined, since_seq: parsed.post_id - 1, limit: 1 }, config);
          continue;
        }
        if (!retry || data?.error !== "rate_limited") break;
      }
      retried = true;
      await wait(retryDelayMs(response.headers.get("retry-after")));
    }
    if (!response.ok) {
      if (parsed.post_id !== undefined && response.status === 404 && data?.error === "post_not_found") {
        throw new Error("post_not_found");
      }
      if (parsed.command === "seat" && data?.error === "open_tasks" && Array.isArray(data.tasks)) {
        throw Object.assign(new Error("open_tasks"), { tasks: data.tasks.map(({ id, from, to, title }) => ({ id, from, to, title })) });
      }
      throw Object.assign(new Error("http_error"), {
        status: response.status,
        apiError: typeof data?.error === "string" ? data.error : undefined,
      });
    }
    if (parsed.post_id !== undefined) {
      const post = data?.posts?.[0];
      if (post?.id !== parsed.post_id) throw new Error("post_not_found");
      data = { posts: [post] };
    }
    return data;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
