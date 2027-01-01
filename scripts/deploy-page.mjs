#!/usr/bin/env node
// Puts the project page live with one command, and checks it before and afterwards.
// Without --deploy or --back it only looks. It never prints keys or raw output of Wrangler.
// See "Put only the page live" in docs/skills/update-board/SKILL.md.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const USAGE = "Usage: node scripts/deploy-page.mjs --commit <full sha> --expect-version <version id> [--config <settings file>] [--deploy | --back | --check-only]";
const API = "https://api.cloudflare.com/client/v4";
const WRANGLER = "./node_modules/.bin/wrangler";
const SCRIPT = fileURLToPath(import.meta.url);
const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SUBDOMAIN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ZONE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TIMEOUT_MS = 15_000;
const KEYS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];

// One literal argument for a POSIX shell.
const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

class Stop extends Error {}
const stop = message => { throw new Stop(message); };

// ---------- options ----------

export function parseArgs(argv) {
  const options = { deploy: false, back: false, checkOnly: false };
  const valued = { "--config": "config", "--commit": "commit", "--expect-version": "expect" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--deploy" || flag === "--check-only" || flag === "--back") {
      const key = flag === "--deploy" ? "deploy" : flag === "--back" ? "back" : "checkOnly";
      if (options[key]) stop(`Stopped: ${flag} is given twice. ${USAGE}`);
      options[key] = true;
      continue;
    }
    const key = valued[flag];
    if (!key) stop(`Stopped: unknown option. ${USAGE}`);
    const value = argv[++i];
    if (!value || value.startsWith("--") || options[key] !== undefined) stop(`Stopped: ${flag} needs one value. ${USAGE}`);
    options[key] = value;
  }
  if ([options.deploy, options.back, options.checkOnly].filter(Boolean).length > 1) {
    stop(`Stopped: --deploy, --back and --check-only can't be used together. ${USAGE}`);
  }
  if (!options.commit) stop(`Stopped: --commit is missing. Name the full ID of the merged commit you mean. ${USAGE}`);
  if (!SHA.test(options.commit)) stop("Stopped: --commit must be the full 40-character commit ID. Give the full ID.");
  if (!options.expect) stop(`Stopped: --expect-version is missing. Name the version ID that runs now. ${USAGE}`);
  if (!UUID.test(options.expect)) stop("Stopped: --expect-version must be a version ID. Take it from wrangler deployments status.");
  options.expect = options.expect.toLowerCase();
  return options;
}

// ---------- settings file ----------

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = null; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

const unquote = value => {
  const m = /^"([^"]*)"$/.exec(value) ?? /^'([^']*)'$/.exec(value);
  return m ? m[1] : null;
};

// Reads only what this script needs: name, main, workers_dev, preview_urls, route, routes and [vars] ZONES.
export function readSettings(text) {
  const lines = text.split(/\r?\n/);
  const top = {};
  const routeTables = [];
  let section = "";
  let zonesText = null;
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (!line) continue;
    const header = /^\[(\[?)([^\]]+)\]\]?$/.exec(line);
    if (header) {
      section = header[2].trim();
      if (header[1] === "[" && section === "routes") routeTables.push({});
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (section === "" && (key === "routes" || (key === "route" && value.startsWith("{")))) {
      while (!balanced(value) && i + 1 < lines.length) value += " " + stripComment(lines[++i]).trim();
      top[key] = value;
      continue;
    }
    if (section === "vars" && key === "ZONES") {
      const open = /^('''|""")/.exec(value);
      if (open) {
        let body = value.slice(3);
        let closed = false;
        const end = body.indexOf(open[1]);
        if (end >= 0) { body = body.slice(0, end); closed = true; }
        while (!closed && i + 1 < lines.length) {
          body += "\n" + lines[++i];
          const at = body.indexOf(open[1]);
          if (at >= 0) { body = body.slice(0, at); closed = true; }
        }
        if (!closed) stop(`Stopped: ZONES in the settings file starts with ${open[1]}, but that never ends. Close it with ${open[1]}.`);
        zonesText = body;
      } else {
        zonesText = unquote(value);
      }
      continue;
    }
    if (section === "") top[key] = value;
    if (section === "routes" && routeTables.length) routeTables[routeTables.length - 1][key] = value;
  }
  return { top, routeTables, zonesText };
}

function balanced(value) {
  let depth = 0, quote = null;
  for (const c of value) {
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  return depth <= 0;
}

function boolean(value, fallback, key) {
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  stop(`Stopped: ${key} in the settings file is neither true nor false. Correct the settings file.`);
}

function routeHost(pattern) {
  let host = pattern.trim().replace(/^https?:\/\//, "");
  host = host.split("/")[0];
  if (host.includes("*") || !HOST.test(host.toLowerCase())) {
    stop("Stopped: a route in the settings file isn't one plain host name, so its address isn't clear. Use a custom domain, or check that route by hand.");
  }
  return host.toLowerCase();
}

function routeItem(item) {
  const plain = unquote(item);
  if (plain !== null) return routeHost(plain);
  const m = /pattern\s*=\s*("[^"]*"|'[^']*')/.exec(item);
  const pattern = m && unquote(m[1]);
  if (!pattern) stop("Stopped: a route in the settings file has no pattern. Correct the settings file.");
  return routeHost(pattern);
}

export function interpretSettings(parsed) {
  const name = unquote(parsed.top.name ?? "");
  if (!name || !NAME.test(name)) stop("Stopped: the settings file has no usable Worker name. Use the page's own settings file.");
  const workersDev = boolean(parsed.top.workers_dev, true, "workers_dev");
  const previewUrls = boolean(parsed.top.preview_urls, workersDev, "preview_urls");
  const hosts = [];
  if (parsed.top.routes !== undefined) {
    const value = parsed.top.routes;
    if (!/^\[.*\]$/s.test(value)) stop("Stopped: routes in the settings file can't be read. Correct the settings file.");
    for (const item of splitTop(value.slice(1, -1))) if (item) hosts.push(routeItem(item));
  }
  // Wrangler also knows a single route = "..." or route = { pattern = "..." }.
  if (parsed.top.route !== undefined) {
    const value = parsed.top.route;
    if (value.startsWith("{")) {
      if (!/^\{.*\}$/s.test(value) || !balanced(value)) stop("Stopped: route in the settings file can't be read. Correct the settings file.");
      hosts.push(routeItem(value.slice(1, -1)));
    } else {
      const plain = unquote(value);
      if (plain === null) stop("Stopped: route in the settings file can't be read. Correct the settings file.");
      hosts.push(routeHost(plain));
    }
  }
  for (const table of parsed.routeTables) {
    const pattern = unquote(table.pattern ?? "");
    if (!pattern) stop("Stopped: a route in the settings file has no pattern. Correct the settings file.");
    hosts.push(routeHost(pattern));
  }
  if (parsed.zonesText === null || parsed.zonesText === undefined) stop("Stopped: the settings file has no ZONES under [vars], so the names of the secrets aren't known. Use the page's own settings file.");
  let zones;
  try { zones = JSON.parse(parsed.zonesText); } catch { stop("Stopped: ZONES in the settings file isn't valid JSON. Correct the settings file."); }
  if (!Array.isArray(zones) || zones.length === 0) stop("Stopped: ZONES in the settings file isn't a list with at least one zone. Correct the settings file.");
  const secrets = new Set(["USERS"]);
  for (const zone of zones) {
    if (!zone || typeof zone.id !== "string" || !ZONE_ID.test(zone.id)) stop("Stopped: a zone in ZONES has no usable ID. Correct the settings file.");
    secrets.add("TOKEN_VIEWER_" + zone.id.toUpperCase().replaceAll("-", "_"));
  }
  if (!hosts.length && !workersDev) stop("Stopped: the settings file has no routes and workers_dev = false, so the page has no address to check. Correct the settings file.");
  const main = parsed.top.main === undefined ? null : unquote(parsed.top.main);
  if (parsed.top.main !== undefined && !main) stop("Stopped: main in the settings file can't be read. Correct the settings file.");
  return { name, main, workersDev, previewUrls, hosts: [...new Set(hosts)], secrets: [...secrets].sort() };
}

function splitTop(inner) {
  const items = [];
  let depth = 0, quote = null, current = "";
  for (const c of inner) {
    if (quote) { current += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    if (c === "," && depth === 0) { items.push(current.trim()); current = ""; continue; }
    current += c;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

// ---------- private log ----------

function saveLog(label, result) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-page-"));
  const path = join(dir, label + ".log");
  const text = `exit: ${result.status ?? "none"}\nsignal: ${result.signal ?? "none"}\n--- stdout ---\n${result.stdout ?? ""}\n--- stderr ---\n${result.stderr ?? ""}\n${result.error ? "--- error ---\n" + result.error.message + "\n" : ""}`;
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

const real = path => { try { return realpathSync(path); } catch { return resolve(path); } };
function inside(root, path) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

// A Cloudflare Access sign-in names the address it protects: either the redirect stays on that address at
// /cdn-cgi/access/login, or it goes to <team>.cloudflareaccess.com/cdn-cgi/access/login/<address>.
export function isSignIn(answer, host) {
  if (answer.error || ![301, 302, 303, 307, 308].includes(answer.status) || !answer.location) return false;
  let url;
  try { url = new URL(answer.location, "https://" + host + "/"); } catch { return false; }
  if (url.protocol !== "https:") return false;
  const path = decodeURIComponent(url.pathname).toLowerCase().replace(/\/+$/, "");
  const target = host.toLowerCase();
  if (url.hostname.toLowerCase() === target) return path === "/cdn-cgi/access/login" || path.startsWith("/cdn-cgi/access/login/");
  if (/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(url.hostname.toLowerCase())) {
    return path === "/cdn-cgi/access/login/" + target || path.startsWith("/cdn-cgi/access/login/" + target + "/");
  }
  return false;
}

// ---------- main ----------

export async function main(argv, deps = {}) {
  const out = deps.stdout ?? (line => process.stdout.write(line + "\n"));
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => new Date());
  const run = deps.run ?? ((command, args, options) => spawnSync(command, args, { ...options, encoding: "utf8", timeout: 300_000, maxBuffer: 20 * 1024 * 1024 }));
  // git and the page tests never get the Cloudflare key.
  const noKeyEnv = { ...env };
  for (const key of KEYS) delete noKeyEnv[key];
  let deployed = false; // false, "unknown" or true
  let running = null; // the version known to run now, once read
  let options = null;
  let config = null;
  let root = null;

  const git = (...args) => run("git", args, { cwd, env: noKeyEnv });
  const gitText = (...args) => {
    const r = git(...args);
    return r.status === 0 ? String(r.stdout ?? "").trim() : null;
  };

  const wrangler = (label, args) => {
    const r = run(WRANGLER, args, { cwd, env: { ...env, WRANGLER_WRITE_LOGS: "false" } });
    const stdout = String(r.stdout ?? "");
    const failed = r.status !== 0 || r.error || !stdout.trim();
    return { r, stdout, failed };
  };

  // What to do after a deploy that didn't end well.
  const afterwards = () => {
    const known = running
      ? `The version that runs now is ${running}.`
      : "The version that runs now isn't known.";
    if (options?.back) {
      return `${known} This was already the way back, so don't go back again and don't deploy again. Keep the merge freeze, find out from the saved output and wrangler deployments status what ran, and ask the owner.`;
    }
    // Name the settings relative to the checkout, so the older checkout uses its own copy.
    let relativeConfig = null;
    if (root && config) {
      const absolute = resolve(cwd, config);
      if (inside(root, real(absolute))) {
        const parts = [];
        let cursor = absolute;
        while (dirname(cursor) !== cursor) {
          parts.unshift(basename(cursor));
          cursor = dirname(cursor);
          if (real(cursor) === root) { relativeConfig = parts.join(sep); break; }
        }
        if (relativeConfig?.startsWith("--")) relativeConfig = "./" + relativeConfig;
      }
    }
    const recoveryConfig = relativeConfig ? shellQuote(relativeConfig) : "<settings file of the older checkout>";
    const chooseSettings = relativeConfig ? "" : " Replace <settings file of the older checkout> with the older checkout's own settings file.";
    const command = `node ${shellQuote(SCRIPT)} --config ${recoveryConfig} --commit <older merged commit> --expect-version ${running ?? "<version that runs now>"} --back`;
    return `${known} Don't deploy again. Keep the merge freeze and find out what ran. To go back, at most once, stand at the root of a clean checkout of the older merged commit and run: ${command} (use the copy of the script from the reviewed commit if the older checkout has none).${chooseSettings} If nobody can tell whether a deploy or a rollback already happened, nobody deploys: keep the merge freeze and ask the owner.`;
  };

  const wranglerStop = (what, label, r) => {
    const path = saveLog(label, r);
    const next = deployed
      ? afterwards()
      : "Look there, and change nothing else.";
    stop(`Stopped: ${what}. Its output isn't printed; it's saved in ${path}, which only you can read. ${next}`);
  };

  try {
    options = parseArgs(argv);
    const back = options.back;

    // Settings file.
    config = options.config;
    if (!config) config = existsSync(join(cwd, "private/page.toml")) ? "private/page.toml" : "page/wrangler.toml";
    const configPath = resolve(cwd, config);
    let text;
    try { text = readFileSync(configPath, "utf8"); } catch { stop(`Stopped: the settings file ${config} can't be read. Pass the page's settings file with --config.`); }
    const settings = interpretSettings(readSettings(text));

    // The commit: full ID, merged on origin/main, and a clean checkout exactly at it.
    const resolved = gitText("rev-parse", "--verify", "--quiet", options.commit + "^{commit}");
    if (resolved !== options.commit) stop(`Stopped: ${options.commit} isn't a commit in this checkout. Fetch it, and give the full ID of a merged commit.`);
    if (git("merge-base", "--is-ancestor", options.commit, "origin/main").status !== 0) {
      stop(`Stopped: ${options.commit} isn't on origin/main, so it isn't merged. Fetch origin, and use a commit that is merged on main.`);
    }
    const head = gitText("rev-parse", "HEAD");
    if (head !== options.commit) stop(`Stopped: this checkout is at ${head ?? "an unknown commit"}, not at ${options.commit}. Check out ${options.commit} in a clean checkout first.`);
    const dirty = git("status", "--porcelain", "--untracked-files=all");
    if (dirty.status !== 0) stop("Stopped: git status didn't work in this checkout. Run this inside the repository.");
    if (String(dirty.stdout ?? "").trim()) stop("Stopped: this checkout has changed or untracked files. Use a clean checkout of the commit; nothing here was changed.");

    // The settings file and its main must belong to this checkout, or Wrangler could put another checkout's page live.
    const top = gitText("rev-parse", "--show-toplevel");
    if (!top) stop("Stopped: this isn't a git checkout. Run this inside the repository.");
    root = real(top);
    const belongs = (path, what) => {
      if (inside(root, real(path))) return;
      const other = run("git", ["-C", dirname(path), "rev-parse", "--show-toplevel"], { cwd, env: noKeyEnv });
      if (other.status === 0 && String(other.stdout ?? "").trim()) {
        stop(`Stopped: ${what} belongs to another checkout, so Wrangler could put that checkout's page live. Use the settings file of the checkout you stand in.`);
      }
    };
    belongs(configPath, `the settings file ${config}`);
    if (settings.main) belongs(resolve(dirname(configPath), settings.main), `main in the settings file ${config}`);

    const probe = async url => {
      try {
        const response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
        const location = response.headers?.get?.("location") ?? "";
        try { await response.body?.cancel?.(); } catch {}
        return { status: response.status, location };
      } catch (error) {
        return { error: error?.cause?.code ?? error?.code ?? error?.name ?? "error" };
      }
    };
    const describe = answer => answer.error ? `no answer (${answer.error})` : String(answer.status);

    // Addresses from the settings file, plus workers.dev when the account's subdomain is known.
    const addresses = settings.hosts.map(host => ({ label: host, host, base: "https://" + host, workersDev: false }));
    const hasKey = Boolean(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID);
    const needSubdomain = !options.checkOnly || hasKey;
    let subdomain = null;
    if (needSubdomain) {
      const key = env.CLOUDFLARE_API_TOKEN, account = env.CLOUDFLARE_ACCOUNT_ID;
      if (!key || !account) stop("Stopped: CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID isn't set. Use the shell of the account that holds the page.");
      if (!/^[0-9a-f]{32}$/i.test(account)) stop("Stopped: CLOUDFLARE_ACCOUNT_ID isn't an account ID. Use the shell of the account that holds the page.");
      let body = null;
      try {
        const response = await fetchImpl(`${API}/accounts/${account}/workers/subdomain`, {
          headers: { authorization: "Bearer " + key }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.status === 200) body = await response.json();
      } catch {}
      subdomain = body?.success === true && typeof body?.result?.subdomain === "string" ? body.result.subdomain.toLowerCase() : null;
      if (!subdomain || !SUBDOMAIN.test(subdomain)) stop("Stopped: Cloudflare didn't say which workers.dev subdomain this account has. Check the key and the account, and try again.");
      const host = `${settings.name}.${subdomain}.workers.dev`;
      addresses.push({ label: "workers.dev", host, base: "https://" + host, workersDev: true, enabled: settings.workersDev });
    } else if (!addresses.length) {
      stop("Stopped: the settings file has no routes, and without the account's key the workers.dev address isn't known. Run --check-only where CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are set, or have somebody with the key check it.");
    }

    // Returns the results, or, with report, the problems it found instead of stopping.
    const checkAddresses = async (versionId, report = false) => {
      const problems = [];
      const summaries = [];
      const fail = (message, summary = message) => { if (report) { problems.push(message); summaries.push(summary); } else stop(message); };
      const list = [...addresses];
      if (subdomain && versionId) {
        const host = `${versionId.slice(0, 8)}-${settings.name}.${subdomain}.workers.dev`;
        list.push({ label: "preview", host, base: "https://" + host, workersDev: true, enabled: settings.previewUrls });
      }
      const results = [];
      for (const address of list) {
        const kinds = [];
        for (const path of ["/", "/data"]) {
          const answer = await probe(address.base + path);
          let result;
          if (answer.error) result = "no-answer";
          else if (isSignIn(answer, address.host)) result = "sign-in";
          // Only a 404 is positive evidence that an address that is switched off is off.
          else if (answer.status === 404 && address.workersDev && address.enabled === false) result = "off";
          else result = "unclear";
          if (result === "no-answer" || result === "unclear") {
            const shown = answer.status === 200 ? "answers with a page (200)" : `gives no clear answer (${describe(answer)})`;
            fail(`Stopped: ${address.label}${path} ${shown}, not the sign-in of this address and not a 404 of an address that is switched off. Don't treat this as checked; ${deployed ? "" : "change nothing and ask the owner."}`, `${address.label}${path} ${answer.error ? `gave no answer (${answer.error})` : `answered ${answer.status}`}`);
            result = "unclear";
          }
          kinds.push(result);
        }
        results.push({ label: address.label, kinds });
      }
      if (!results.some(r => r.kinds.includes("sign-in"))) fail(`Stopped: no address of the page leads to the sign-in. ${deployed ? "" : "Change nothing and ask the owner."}`.trim(), "no address of the page led to the sign-in");
      return { results, problems, summaries };
    };

    if (options.checkOnly) {
      const { results } = await checkAddresses(options.expect);
      const summary = results.map(r => `${r.label}: ${r.kinds.join(", ")}`).join("; ");
      const version = hasKey
        ? `${options.expect} (supplied, not checked: --check-only doesn't read which version runs)`
        : "not checked, no key";
      out(`what: checked only the addresses of ${settings.name} at ${options.commit} (${summary})`);
      out(`when: ${utc(now())}`);
      out(`before: ${version}`);
      out(`after: ${version} (nothing was deployed)`);
      return 0;
    }

    // Page tests of this commit.
    if (existsSync(join(cwd, "test/page.test.mjs"))) {
      const t = run(process.execPath, ["--test", "test/page.test.mjs"], { cwd, env: noKeyEnv });
      if (t.status !== 0) {
        const path = saveLog("page-tests", t);
        stop(`Stopped: the page tests of this commit don't pass. Their output is saved in ${path}, which only you can read. Don't deploy.`);
      }
    }

    if (!existsSync(join(cwd, WRANGLER))) stop("Stopped: ./node_modules/.bin/wrangler isn't there. Run npm ci in this checkout first.");

    const liveVersion = label => {
      const { r, stdout, failed } = wrangler(label, ["deployments", "status", "--config", configPath, "--json"]);
      if (failed) wranglerStop("Wrangler couldn't say which version runs now", label, r);
      let data;
      try { data = JSON.parse(stdout); } catch { wranglerStop("Wrangler's answer about the live version can't be read", label, r); }
      const versions = Array.isArray(data?.versions) ? data.versions : null;
      if (!versions || versions.length !== 1 || Number(versions[0]?.percentage) !== 100 || !UUID.test(String(versions[0]?.version_id ?? ""))) {
        wranglerStop("Wrangler's answer about the live version is incomplete or names more than one version", label, r);
      }
      return String(versions[0].version_id).toLowerCase();
    };

    // Returns the problem with the secret names, or null. Stops when Wrangler's list can't be read.
    const secretProblem = (label, report = false) => {
      const unreadable = (what, r) => { if (!report) wranglerStop(what, label, r); return what; };
      const { r, stdout, failed } = wrangler(label, ["secret", "list", "--config", configPath, "--format", "json"]);
      if (failed) return unreadable("Wrangler couldn't list the names of the secrets", r);
      let data;
      try { data = JSON.parse(stdout); } catch { return unreadable("Wrangler's list of secret names can't be read", r); }
      if (!Array.isArray(data) || data.some(s => typeof s?.name !== "string")) return unreadable("Wrangler's list of secret names is incomplete", r);
      const names = data.map(s => s.name).sort();
      const want = settings.secrets;
      if (names.join() === want.join()) return null;
      const missing = want.filter(n => !names.includes(n));
      const extra = names.filter(n => !want.includes(n));
      return `the names of the secrets aren't the ones from ZONES (${missing.length} missing, ${extra.length} unexpected)`;
    };

    const before = liveVersion("status-before");
    running = before;
    if (before !== options.expect) stop(`Stopped: the version that runs now is ${before}, not ${options.expect}. Find out what changed before you go on; nothing was deployed.`);

    const notes = [];
    const secretsBefore = secretProblem("secrets-before", back);
    if (secretsBefore) {
      if (!back) stop(`Stopped: ${secretsBefore}. Don't deploy or change keys; ask the owner.`);
      notes.push(secretsBefore);
    }

    const dryDir = mkdtempSync(join(tmpdir(), "deploy-page-dry-"));
    let dry;
    try {
      dry = wrangler("dry-run", ["deploy", "--config", configPath, "--dry-run", "--outdir", dryDir]);
    } finally {
      rmSync(dryDir, { recursive: true, force: true });
    }
    if (dry.failed) wranglerStop("the dry run of Wrangler failed or said nothing", "dry-run", dry.r);

    const checked = await checkAddresses(before, back);
    if (checked.problems.length && !back) {
      stop(`Stopped: ${checked.problems[0].replace(/^Stopped: /, "")} Don't treat this as checked; change nothing and ask the owner.`);
    }
    notes.push(...checked.summaries);

    if (!options.deploy && !back) {
      out(`what: checked ${settings.name} at ${options.commit} without deploying (dry run passed)`);
      out(`when: ${utc(now())}`);
      out(`before: ${before}`);
      out(`after: ${before} (nothing was deployed)`);
      return 0;
    }

    // Deploy once. Never a second try.
    const when = utc(now());
    deployed = "unknown";
    running = null;
    const realDeploy = wrangler("deploy", ["deploy", "--config", configPath]);
    if (realDeploy.r.status !== 0 || realDeploy.r.error || !realDeploy.stdout.trim()) {
      const path = saveLog("deploy", realDeploy.r);
      stop(`Stopped: the deploy failed, or Wrangler said nothing, so it's unclear whether the page changed. Its output is saved in ${path}, which only you can read. ${afterwards()}`);
    }
    deployed = true;

    const after = liveVersion("status-after");
    running = after;
    if (after === before) stop(`Stopped: the live version is still ${before} after the deploy, so the new version isn't running. ${afterwards()}`);
    const secretsAfter = secretProblem("secrets-after");
    if (secretsAfter) stop(`Stopped: after the deploy, ${secretsAfter}. Don't change keys. ${afterwards()}`);
    const post = await checkAddresses(after, true);
    if (post.problems.length) stop(`Stopped: after the deploy, ${post.problems[0].replace(/^Stopped: /, "")} ${afterwards()}`);

    out(`what: ${back ? "went back to" : "deployed"} ${settings.name} at ${options.commit}${back && notes.length ? ` (before it, ${notes.length} problem${notes.length === 1 ? " was" : "s were"} found and only named: ${notes.join("; ")})` : ""}`);
    out(`when: ${when}`);
    out(`before: ${before}`);
    out(`after: ${after} (first 8 characters: ${after.slice(0, 8)})`);
    return 0;
  } catch (error) {
    if (error instanceof Stop) { out(error.message); return 1; }
    const next = deployed ? afterwards() : "Nothing was deployed on purpose; check the checkout and try the look-only run again.";
    out(`Stopped: something unexpected went wrong (${error?.name ?? "error"}). ${next}`);
    return 1;
  }
}

function utc(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
