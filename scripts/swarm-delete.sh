#!/usr/bin/env bash
set -euo pipefail
export -n TOKEN_ADMIN CURSOR_API_KEY

usage() {
  echo 'Usage: swarm-delete.sh --project-id SLUG [--archive] [--directory PARENT [--delete-dir]] [--confirm SLUG]' >&2
  echo 'Dry run by default. Pass --confirm with the exact project ID to execute.' >&2
  exit 2
}
fail() { echo "$1" >&2; exit 1; }

project='' archive=false delete_dir=false parent='' confirm=''
while (( $# )); do
  case $1 in
    --archive) archive=true; shift; continue ;;
    --delete-dir) delete_dir=true; shift; continue ;;
    --project-id) (( $# >= 2 )) || usage; project=$2 ;;
    --confirm) (( $# >= 2 )) && [[ -z $confirm && -n $2 ]] || usage; confirm=$2 ;;
    --directory) (( $# >= 2 )) && [[ -n $2 && $2 != -* ]] || usage; parent=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ $project =~ ^[a-z0-9][a-z0-9_-]{0,99}$ ]] || usage
[[ -z $confirm ]] || [ "$confirm" = "$project" ] || fail '--confirm must match --project-id exactly'
[[ $delete_dir == false || -n $parent ]] || fail 'Pass --directory PARENT with --delete-dir'
: "${BOARD_URL:?Set BOARD_URL}" "${TOKEN_ADMIN:?Set TOKEN_ADMIN}" "${TRUST_ZONE:?Set TRUST_ZONE}"
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
node "$scripts/private-config.mjs" "$TRUST_ZONE" >/dev/null || exit 1

# Keep the token out of both argv and the child environment.
node --input-type=module - "$project" "$archive" "$delete_dir" "$parent" "$confirm" 3<<<"$TOKEN_ADMIN" <<'NODE'
import { constants, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [id, archive, deleteDir, parent, confirm] = process.argv.slice(2);
const origin = process.env.BOARD_URL.replace(/\/$/, "");
const zone = process.env.TRUST_ZONE;
const token = readFileSync(3, "utf8").slice(0, -1);
function fail(message) {
  console.error(message);
  process.exit(1);
}
if (!/^[!-~]+$/.test(token) || token.includes(",")) fail("Invalid admin credential");
if (!URL.canParse(origin) || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) {
  fail("Use an HTTPS board origin without credentials, path or query");
}

function request(path, method = "GET") {
  return fetch(new URL(path, origin), {
    method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { authorization: "Bearer " + token },
  }).catch(() => null);
}

const httpStatus = response => response ? "HTTP " + response.status : "no HTTP response";

async function api(path, method = "GET", optional = false) {
  const response = await request(path, method);
  const data = response?.status === 200 ? await response.json().catch(() => null) : null;
  if (data === null) {
    const message = `Board ${method} ${path} failed (${httpStatus(response)})`;
    if (!optional) fail(message);
    console.error("Warning: " + message);
  }
  return data;
}

async function findProject() {
  const { projects, has_more } = await api("/api/projects");
  if (has_more || !Array.isArray(projects) || projects.some(p => typeof p?.project_id !== "string"
    || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(p.project_id))) fail("Invalid project list (HTTP 200)");
  return projects.find(p => p.project_id === id);
}

async function checkDeleteSupport(path) {
  // Probe the route without changing the board, particularly before archiving.
  const response = await request(path);
  if (response?.status !== 405 || !response.headers.get("allow")?.split(/\s*,\s*/).includes("DELETE")) {
    fail(`Board DELETE support not confirmed by GET ${path} (${httpStatus(response)})`);
  }
}

async function deleteProject(path) {
  const response = await request(path + "?confirm=" + confirm, "DELETE");
  const deleted = response?.ok ? await response.json().catch(() => null) : null;
  if (deleted?.project_id === id && deleted.deleted === true) {
    console.log("Deleted project " + id + ". GitHub repository unchanged.");
    return;
  }
  const message = `Board DELETE ${path} not confirmed (${httpStatus(response)})`;
  // Never override a refusal or a contradictory success response. A timeout,
  // truncated body or server error can happen after the delete committed.
  const ambiguous = !response || response.status === 408 || response.status >= 500 || (response.ok && deleted === null);
  if (!ambiguous) fail(message);
  console.error("Warning: " + message + ". Checking the project list.");
  if (await findProject()) fail("Project deletion not confirmed. The project ID is still present.");
  console.log("Verified project " + id + " is gone. GitHub repository unchanged.");
}

async function postCount(path) {
  // Admin previews have no cursor. Bound the scan even if a live board keeps growing.
  let count = 0, since = 0;
  for (let page = 0; page < 100; page++) {
    const data = await api(path + "/posts?ack=false&max_bytes=262144&since_seq=" + since, "GET", true);
    if (!Array.isArray(data?.posts)) break;
    const last = data.posts.at(-1)?.id;
    if (data.posts.length && (!Number.isSafeInteger(last) || last <= since)) break;
    count += data.posts.length;
    if (data.has_more === false) return count;
    if (!data.has_more || !data.posts.length) break;
    since = last;
  }
  return count ? "at least " + count + " (incomplete)" : "unavailable";
}

function inspectCheckout(repo) {
  if (typeof repo !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/([a-zA-Z0-9_][a-zA-Z0-9._-]*(?<!\.git)|\.github(-private)?)$/.test(repo)) {
    return { detail: "no safe path for the registered repository" };
  }
  const name = repo.split("/")[1];
  const root = resolve(parent);
  const target = join(root, name);

  function readRegular(file) {
    if (!lstatSync(file).isFile()) return "";
    return readFileSync(file, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  }

  // Accept the ordinary GitHub clone formats. Never run Git, follow config
  // includes or print a remote URL (which could contain credentials).
  function matchesOrigin() {
    const urls = [];
    let inOrigin = false;
    for (const raw of readRegular(join(name, ".git", "config")).split("\n")) {
      const line = raw.trim();
      if (line.endsWith("\\") || /^\[include/i.test(line)) return false;
      if (line.startsWith("[")) {
        const remote = /^\[remote\s+"([^"\\]+)"\]\s*(?:[#;].*)?$/i.exec(line);
        if (!remote && /^\[remote\b/i.test(line)) return false;
        inOrigin = remote?.[1] === "origin";
      } else if (inOrigin && /^url\s*=/i.test(line)) {
        urls.push(line.slice(line.indexOf("=") + 1).trim());
      }
    }
    return urls.length === 1 && ["https://github.com/", "git@github.com:", "ssh://git@github.com/"]
      .some(prefix => urls[0] === prefix + repo || urls[0] === prefix + repo + ".git");
  }

  function verified(dir) {
    if (!dir.isDirectory() || realpathSync(name) !== target || dir.dev !== lstatSync(".", { bigint: true }).dev
      || !lstatSync(join(name, ".git")).isDirectory() || !matchesOrigin()) return false;
    const doc = readRegular(join(name, "BOARD.md"));
    // Compare complete values in Markdown or shell assignments, never source the file.
    const values = new Set(doc.split(/[\s`*"'|=<>()[\],]+/));
    const field = /\bproject[ _-]id\b[`*"' \t]*[:=|][`*"' \t]*([\w.-]+)/i.exec(doc);
    return values.has(origin) && values.has(zone) && (values.has(repo) || values.has("https://github.com/" + repo))
      && (field ? field[1] === id : values.has(id));
  }

  let original;
  const failure = { target, detail: "unsafe or inaccessible path" };
  try {
    const home = realpathSync(homedir());
    if (parent.split("/").includes("..") || root === "/" || root === home || realpathSync(root) !== root
      || dirname(target) !== root || [home, process.cwd()].some(path => path === target || path.startsWith(target + "/"))) {
      return failure;
    }
    // Pin the parent as our working directory across the network requests.
    process.chdir(root);
    original = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (!original) return { target, detail: "missing" };
    failure.detail = "exists, verification failed";
    if (!verified(original)) return failure;
  } catch { return failure; }
  return {
    target, detail: "exists, verification passed",
    remove() {
      const current = lstatSync(name, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || !verified(current)) {
        fail("Checkout changed during deletion");
      }
      rmSync(name, { recursive: true });
    },
  };
}

async function listAgents(path) {
  const { agents } = await api(path + "/agents") ?? {};
  if (!Array.isArray(agents)) fail("Invalid agent list");
  if (agents.some(agent => agent?.status !== "offline")) {
    console.error("Warning: Some agents may still be active. Stop their cloud sessions separately.");
  }
  return agents;
}

if ((await api("/api/zone"))?.trust_zone !== zone) fail("Board trust zone mismatch or verification failed");
const project = await findProject();
if (!project) fail("Project not found");
if (project.status !== "active" && project.status !== "archived") fail("Unknown project status");

const path = "/api/projects/" + id;
const active = project.status === "active";
const removeDir = deleteDir === "true";
const checkout = removeDir || (!confirm && parent) ? inspectCheckout(project.repo) : null;
const needsArchive = active && archive !== "true";
const unsafe = removeDir && !checkout.remove;

if (confirm && needsArchive) fail("Project is active. Archive it first or pass --archive");
if (confirm && unsafe) fail("Refusing unsafe or unverified checkout");
await checkDeleteSupport(path);

if (!confirm) {
  console.log("Dry run. No changes will be made.");
  console.log("Trust zone    " + zone);
  console.log("project_id    " + id);
  console.log("Status        " + project.status);
  const agents = await listAgents(path);
  console.log("Registered agents " + (agents.length ? "(status, last update)" : "(none)"));
  for (const { agent_id, status, updated_at } of agents) {
    const updated = Number.isFinite(updated_at) && new Date(updated_at).toJSON();
    console.log("  " + agent_id + "  " + status + "  " + (updated || "unknown"));
  }
  console.log("Posts         " + await postCount(path));
  if (checkout) console.log("Local checkout  " + (checkout.target || "") + " (" + checkout.detail + ")");
  if (needsArchive) console.log("Would refuse to delete an active project without --archive.");
  if (unsafe) console.log("Would refuse deletion because the checkout could not be verified.");
  const ready = !needsArchive && !unsafe;
  if (ready) {
    console.log(active ? "Would archive first, then permanently delete the board." : "Would permanently delete the archived board.");
  }
  console.log(ready && removeDir
    ? "Would remove the checkout including uncommitted work, unpushed commits, local branches, stashes and ignored files."
    : "No local files would be removed.");
  if (ready) console.log("To execute, repeat with --confirm " + id);
  else process.exitCode = 1;
} else {
  if (active) {
    const archived = await api(path + "/archive", "POST");
    if (archived?.project_id !== id || archived.status !== "archived") fail("Project archive not confirmed");
    console.log("Archived project " + id);
  }
  await listAgents(path);
  await deleteProject(path);
  if (removeDir) {
    try { checkout.remove(); }
    catch { fail("Project deleted but local checkout removal failed"); }
    console.log("Removed local checkout");
  }
}
NODE
