import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { localWorker } from "./worker.mjs";

// Exercise the full fetch wrapper with a simulated clock, instrumented object
// namespaces and a counting binding. Only the DO base class needs a Node stub.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class DurableObject {}", shortCircuit: true };
    }
    if (context.parentURL?.endsWith(".ts") && /^\.\/\w+$/.test(specifier)) specifier += ".ts";
    return next(specifier, context);
  },
});
const { default: worker } = await import("../src/index.ts");
const { limits } = await import("../src/throttle.ts");
hooks.deregister();

const first = "192.0.2.1", other = "192.0.2.2";
const seats = ["admin", "poller", "codex", "cursor"];
const projects = "/api/projects";
let start = 0;

function harness(t, expectedWarnings = 0) {
  // Start each scenario beyond every previous window in this isolate.
  start += 1_000_000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const logs = [], objects = [], checks = [];
  for (const method of ["log", "info", "warn", "error", "debug", "trace"]) {
    t.mock.method(console, method, (...args) => logs.push([method, ...args]));
  }
  t.after(() => assert.deepEqual(logs, Array(expectedWarnings).fill(["error", "rate_limiter_failed"])));

  const counts = new Map();
  const env = {
    TRUST_ZONE: "zone-a",
    ...Object.fromEntries(seats.map(id => ["TOKEN_" + id.toUpperCase(), crypto.randomUUID()])),
    AUTH_FAILURES: {
      async limit({ key }) {
        checks.push(key);
        const bucket = key + ":" + Math.floor(now / 60_000);
        const count = counts.get(bucket) ?? 0;
        counts.set(bucket, count + 1);
        return { success: count < 10 };
      },
    },
    REGISTRY: {
      getByName() {
        objects.push("REGISTRY");
        return {
          poll: () => ({ polled_projects: 0, failed_projects: [], targeted: [], open_grab_offers: [], escalations: [] }),
          lookup: id => ({ status: "active", board_name: id }),
          list: () => ({ status: 200, data: {} }),
        };
      },
    },
    BOARD: {
      getByName() {
        objects.push("BOARD");
        return { post: () => ({ status: 201, data: { id: 1 } }) };
      },
    },
  };

  async function call({ path = projects, role, auth, ip = first, body, extra } = {}) {
    const headers = { ...extra };
    if (ip) headers["CF-Connecting-IP"] = ip;
    if (role) headers.authorization = "Bearer " + env["TOKEN_" + role.toUpperCase()];
    else if (auth) headers.authorization = auth;
    const response = await worker.fetch(new Request("https://board.invalid" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers,
    }), env);
    assert.equal(response.headers.get("cache-control"), "no-store");
    if (response.status === 429) {
      assert.match(response.headers.get("retry-after"), /^[1-9]\d*$/);
      assert.deepEqual(await response.json(), { error: "rate_limited" });
    }
    return response;
  }
  return { call, objects, checks, env, advance(ms) { now += ms; } };
}

test("missing and malformed credentials share a limit and are rejected before hashing", async t => {
  const { call, objects, checks, advance, env } = harness(t);
  for (let n = 0; n < 10; n++) {
    const response = await call({ auth: n % 2 ? "Bearer bad value" : undefined });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  }
  env.TOKEN_CODEX = crypto.randomUUID(); // Force a cache miss if verification runs.
  const digest = t.mock.method(crypto.subtle, "digest");
  for (const auth of [undefined, "Basic bad", "Bearer", "Bearer bad,token", "Bearer bad value"]) {
    assert.equal((await call({ auth })).status, 429);
  }
  advance(59_999);
  assert.equal((await call()).headers.get("retry-after"), "1");
  assert.equal(digest.mock.callCount(), 0);
  assert.deepEqual(checks, Array(11).fill(first), "cache refusals during the flood");
  assert.equal((await call({ ip: other })).status, 401);
  advance(1);
  assert.equal((await call()).status, 401);
  assert.deepEqual(objects, []);
});

test("changing well-formed wrong bearers exhausts the caller's allowance, never a seat's", async t => {
  const { call, checks, objects } = harness(t);
  for (let i = 0; i < 11; i++) {
    assert.equal((await call({ auth: "Bearer wrong-" + i })).status, i < 10 ? 401 : 429);
  }
  assert.equal((await call()).status, 429);
  assert.equal((await call({ auth: "Bearer wrong-10", ip: other })).status, 401);
  assert.deepEqual(objects, []);
  for (const role of seats) assert.equal((await call({ role })).status, 200);
  assert.deepEqual(checks, [...Array(11).fill(first), other]);
});

test("a warm wrong bearer costs one digest and rotating or duplicating a credential takes effect immediately", async t => {
  const { call, env } = harness(t);
  const auth = "Bearer " + env.TOKEN_CURSOR;
  assert.equal((await call({ auth })).status, 200);
  const digest = t.mock.method(crypto.subtle, "digest");
  assert.equal((await call({ auth: "Bearer wrong" })).status, 401);
  assert.equal(digest.mock.callCount(), 1);
  env.TOKEN_CURSOR = crypto.randomUUID();
  assert.equal((await call({ auth })).status, 401);
  assert.equal((await call({ role: "cursor" })).status, 200);
  env.TOKEN_CURSOR = env.TOKEN_CODEX;
  assert.equal((await call({ role: "codex" })).status, 503);
});

test("REST and MCP failures share one fallback key even without CF-Connecting-IP", async t => {
  const { call, checks, objects } = harness(t);
  const mcp = { path: "/mcp", body: { jsonrpc: "2.0", id: 1, method: "ping" }, ip: null };
  for (let i = 0; i < 10; i++) assert.equal((await call(mcp)).status, 401);
  assert.equal((await call({ ...mcp, auth: "Bearer wrong" })).status, 429);
  assert.equal((await call({ ip: null })).status, 429);
  assert.deepEqual(checks, Array(11).fill("unknown"));
  assert.deepEqual(objects, []);
});

test("poller runs twice per second for ten minutes without a limiter subrequest", async t => {
  const { call, advance, checks, objects } = harness(t);
  const seat = t.mock.method(limits, "seat");
  for (let n = 0; n < 1200; n++) {
    assert.equal((await call({ role: "poller", path: "/api/poll" })).status, 200);
    advance(500);
  }
  assert.equal(objects.length, 1200);
  assert.equal((await call({ role: "admin" })).status, 200);
  assert.equal(seat.mock.callCount(), 0);
  assert.deepEqual(checks, []);
});

test("two seats sharing one address each get 42/min, a 20-request burst and an independent ceiling", async t => {
  const { call, advance, checks } = harness(t);
  const request = role => call({ role, path: "/api/zone" });
  for (let n = 0; n < 42; n++) {
    for (const role of ["codex", "cursor"]) assert.equal((await request(role)).status, 200);
    advance(Math.floor(60_000 / 42));
  }
  for (const role of ["codex", "cursor"]) {
    for (let n = 0; n < 20; n++) assert.equal((await request(role)).status, 200);
  }
  // Saturate just one seat. Ordinary traffic alone cannot detect an IP key.
  for (let n = 62; n < 1200; n++) assert.equal((await request("codex")).status, 200);
  assert.equal((await request("cursor")).status, 200);
  assert.equal((await call({ role: "codex", ip: other })).status, 429);
  advance(1000);
  assert.equal((await request("codex")).status, 200);
  assert.deepEqual(checks, []);
});

test("rejected REST and MCP writes never reach either Durable Object", async t => {
  const { call, objects } = harness(t);
  const args = { to: "cos", body: "test" };
  const post = { role: "codex", path: projects + "/sample/posts", body: args };
  const mcp = { role: "codex", path: "/mcp", body: {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "board_post", arguments: { project_id: "sample", ...args } },
  } };
  assert.equal((await call(post)).status, 201);
  assert.equal((await call(mcp)).status, 200);
  // The second write already knows where the board is.
  assert.deepEqual(objects, ["REGISTRY", "BOARD", "BOARD"]);
  objects.length = 0;
  for (let n = 2; n < 1200; n++) assert.equal((await call({ role: "codex", path: "/api/zone" })).status, 200);
  assert.equal((await call(post)).status, 429);
  assert.deepEqual(objects, []);
  assert.equal((await call(mcp)).status, 429);
  assert.deepEqual(objects, []);
});

test("public health is usable each minute and has a separate caller limit", async t => {
  const { call, checks, advance, objects } = harness(t);
  const health = { path: "/health" };
  for (let n = 0; n < 10; n++) {
    advance(60_000);
    assert.deepEqual(await (await call(health)).json(), { ok: true });
  }
  for (let n = 1; n < 120; n++) assert.equal((await call(health)).status, 200);
  assert.equal((await call(health)).status, 429);
  assert.equal((await call({ ...health, ip: other })).status, 200);
  assert.deepEqual(checks, []);
  assert.equal((await call()).status, 401);
  advance(60_000);
  assert.equal((await call(health)).status, 200);
  assert.deepEqual(objects, []);
});

// Headers a client can send to claim an address, each in its usual form. Only
// CF-Connecting-IP, which Cloudflare sets, may key a limit.
const victim = "2001:db8::7";
const forwarding = ip => ({
  "X-Forwarded-For": ip, "X-Real-IP": ip, "True-Client-IP": ip,
  "Forwarded": ip.includes(":") ? `for="[${ip}]"` : "for=" + ip, "CF-Connecting-IPv6": ip,
});
// Mix families, out of step with alternating bearers, so a parser that accepts
// only one family is still caught on both paths that charge a failure.
const rotating = n => forwarding(n % 3 ? "198.51.100." + n : "2001:db8:f::" + n.toString(16));

test("forwarding headers cannot evade a failure limit, spend another address's or replace the fallback", async t => {
  const { call, checks, objects } = harness(t);
  // Missing and wrong bearers are charged in different places, so alternate them.
  async function flood(ip, extra) {
    for (let n = 0; n < 11; n++) {
      const auth = n % 2 ? "Bearer wrong-" + n : undefined;
      assert.equal((await call({ ip, auth, extra: extra(n) })).status, n < 10 ? 401 : 429);
    }
  }
  await flood(first, rotating);
  await flood(other, () => forwarding(victim));
  assert.equal((await call({ ip: victim })).status, 401);
  await flood(null, rotating);
  assert.deepEqual(checks, [
    ...Array(11).fill(first), ...Array(11).fill(other), victim, ...Array(11).fill("unknown"),
  ]);
  assert.deepEqual(objects, []);
});

test("forwarding headers cannot evade the health limit, spend another address's or replace the fallback", async t => {
  const { call, checks } = harness(t);
  const health = t.mock.method(limits, "health");
  async function flood(ip, extra) {
    for (let n = 0; n < 121; n++) {
      assert.equal((await call({ path: "/health", ip, extra: extra(n) })).status, n < 120 ? 200 : 429);
    }
  }
  await flood(first, rotating);
  await flood(other, () => forwarding(victim));
  assert.equal((await call({ path: "/health", ip: victim })).status, 200);
  await flood(null, rotating);
  assert.deepEqual(health.mock.calls.map(({ arguments: [key] }) => key), [
    ...Array(121).fill(first), ...Array(121).fill(other), victim, ...Array(121).fill("unknown"),
  ]);
  assert.deepEqual(checks, []);
});

test("limiter faults keep seats and health available, reject failures and log only fixed text", async t => {
  const { call, env, advance } = harness(t, 2);
  const fail = async () => { throw new Error("private " + first + env.TOKEN_CODEX); };
  t.mock.method(limits, "seat", fail);
  t.mock.method(limits, "health", fail);
  env.AUTH_FAILURES.limit = fail;
  assert.equal((await call({ role: "codex" })).status, 200);
  assert.equal((await call({ path: "/health" })).status, 200);
  advance(60_000);
  assert.equal((await call()).status, 429);
  assert.equal((await call({ auth: "Bearer bad" })).status, 429);
});

test("address churn evicts old local entries, leaving the shared failure limit in force", async () => {
  let checks = 0;
  const env = { AUTH_FAILURES: { limit() { checks++; return { success: false }; } } };
  const now = Date.now();
  const key = "2001:db8::1";
  for (let i = 0; i < 120; i++) limits.health(key, now);
  assert.equal(limits.health(key, now), 60_000);
  await limits.failed(key, now, env);
  for (let i = 0; i < 4096; i++) {
    const ip = "2001:db8:1::" + i.toString(16);
    limits.health(ip, now);
    await limits.failed(ip, now, env);
  }
  assert.equal(limits.health(key, now), 0);
  assert.equal(await limits.failed(key, now, env), 60_000);
  assert.equal(checks, 4098);
});

test("Wrangler enforces the configured binding against a real local flood", async t => {
  const request = await localWorker(fn => t.after(fn));
  // Miniflare aligns windows to the wall clock. Even if this burst straddles
  // a boundary, one of the two windows must contain an eleventh attempt.
  for (let n = 1; n <= 21; n++) {
    const { status } = await request("wrong", projects, undefined, null);
    if (n > 10 && status === 429) return;
    assert.equal(status, 401);
  }
  assert.fail("no 429 from the configured binding");
});
