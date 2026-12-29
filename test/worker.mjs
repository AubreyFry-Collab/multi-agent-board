import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

const roles = ["admin", "poller", "viewer", "claude1", "claude2", "codex", "cursor", "cos"];
const tokens = Object.fromEntries(roles.map(role => [role, randomUUID()]));

export async function localWorker(after, overrides = {}, environment = "zone-a",
                                  { staleSeconds = 1800, windowSeconds = 1, entry = "src/index.ts", dir: existing } = {}) {
  const dir = existing ?? await mkdtemp(join(tmpdir(), "board-test-"));
  const config = await readFile("wrangler.toml", "utf8");
  await writeFile(join(dir, "wrangler.toml"), config.replace("src/index.ts", resolve(entry)));
  const vars = Object.entries({ ...tokens, ...overrides })
    .filter(([, token]) => token !== undefined)
    .map(([role, token]) => {
      const name = role === role.toUpperCase() ? role : `TOKEN_${role.toUpperCase()}`;
      // Quote so values with surrounding whitespace reach the Worker unchanged.
      // Write a literal tab: quoted .dev.vars values do not expand the tab escape.
      return `${name}=${JSON.stringify(token).replaceAll("\\t", "\t")}`;
    });
  await writeFile(join(dir, ".dev.vars"),
    [...vars, `OFFER_WINDOW_SECONDS=${windowSeconds}`, `AGENT_STALE_SECONDS=${staleSeconds}`].join("\n"), { mode: 0o600 });
  const child = spawn(resolve("node_modules/.bin/wrangler"), [
    "dev", "--local", "--port", "0", "--inspector-port", "0",
    ...(environment ? ["--env", environment] : []),
  ], {
    cwd: dir, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, WRANGLER_SEND_METRICS: "false", CI: "true", NO_COLOR: "1" },
  });
  const exited = new Promise(resolve => child.once("exit", resolve));
  after(async () => {
    if (child.exitCode === null && !child.signalCode) process.kill(-child.pid, "SIGTERM");
    await exited;
    if (!existing) await rm(dir, { force: true, recursive: true, maxRetries: 3 });
  });
  const origin = await new Promise((resolve, reject) => {
    let log = "";
    const fail = () => reject(new Error(`Wrangler failed to start: ${log.replaceAll(dir, "<temp>")}`));
    const timer = setTimeout(fail, 20000);
    child.once("error", reject);
    child.once("exit", () => { clearTimeout(timer); fail(); });
    function output(data) {
      log += stripVTControlCharacters(data.toString());
      const match = /Ready on (http:\/\/\S+)/.exec(log);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    }
    child.stdout.on("data", output);
    child.stderr.on("data", output);
  });

  async function request(role, path, body, expected = 200, method = body === undefined ? "GET" : "POST") {
    const headers = { "content-type": "application/json" };
    if (role) headers.authorization = `Bearer ${tokens[role] ?? randomUUID()}`;
    const response = await fetch(new URL(path, origin), {
      method, headers, body: body instanceof ReadableStream ? body : JSON.stringify(body), duplex: "half",
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = response.status === 202 ? null : await response.json();
    if (expected !== null) {
      assert.equal(response.status, expected, `${role} ${method} ${path}: ${JSON.stringify(data)}`);
      return data;
    }
    return { status: response.status, data };
  }
  assert.deepEqual(await request(null, "/health"), { ok: true });
  request.origin = origin;
  request.tokens = tokens;
  request.dir = dir;
  return request;
}
