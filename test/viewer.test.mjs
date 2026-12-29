import assert from "node:assert/strict";
import { test } from "node:test";
import { isAgent } from "../src/auth.ts";
import { localWorker } from "./worker.mjs";

const start = (t, overrides) => localWorker(fn => t.after(fn), overrides);
async function demo(request) {
  await request("admin", "/api/projects", { project_id: "demo" }, 201);
  const { id } = await request("claude1", "/api/projects/demo/posts", { to: "cos", kind: "task", title: "Merge it", body: "secret text" }, 201);
  return id;
}

test("only the five agents count as agents", () => {
  assert.deepEqual(["claude1", "claude2", "codex", "cursor", "cos", "admin", "poller", "viewer"].filter(isAgent), ["claude1", "claude2", "codex", "cursor", "cos"]);
});

test("the viewer's key opens two routes and nothing else, by any method and over MCP", async t => {
  const request = await start(t);
  const project = "/api/projects/demo", post = `${project}/posts/${await demo(request)}`;
  const open = ["/api/zone", "/api/overview"];
  const closed = ["/", "/api", "/api/", "/api/zone/", "/api/overview/", "/api/overview/demo", "/api/poll", "/api/projects", project, project + "/agents",
    project + "/agents/heartbeat", project + "/posts", project + "/posts?ack=false&since_seq=0", project + "/archive", post,
    ...["claim", "complete", "release", "force-release"].map(action => `${post}/${action}`), project + "?confirm=demo", "/mcp", "/unknown"];
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: { project_id: "demo" } } };
  async function refused(route, methods) {
    for (const method of methods) {
      assert.deepEqual(await request("viewer", route, method === "GET" ? undefined : call, 403, method), { error: "forbidden" }, `${method} ${route}`);
    }
  }
  // All methods on the open routes, and those that the board uses on the others. The key may ask 120 times a minute.
  for (const route of open) await refused(route, ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
  for (const route of closed) await refused(route, ["GET", "POST", "DELETE"]);
  assert.deepEqual(await request("viewer", "/api/zone"), { trust_zone: "zone-a" });
  const { trust_zone, now, projects } = await request("viewer", "/api/overview");
  assert.equal(trust_zone, "zone-a");
  assert.ok(Math.abs(now - Date.now()) < 60_000);
  assert.deepEqual(projects.map(p => p.project_id), ["demo"]);
  // Agents and the admin may read it as well. The poller has no use for it.
  for (const role of ["claude1", "claude2", "codex", "cursor", "cos", "admin"]) {
    assert.equal((await request(role, "/api/overview")).projects.length, 1, role);
  }
  await request("poller", "/api/overview", undefined, 403);
  await request(null, "/api/overview", undefined, 401);
  for (const method of ["POST", "DELETE"]) assert.deepEqual(await request("admin", "/api/overview", {}, 405, method), { error: "method_not_allowed" });
});

test("the viewer has a limit of its own, which doesn't touch the agents", async t => {
  const request = await start(t);
  const statuses = [];
  for (let i = 0; i < 125; i++) statuses.push((await request("viewer", "/api/zone", undefined, null)).status);
  assert.deepEqual([...new Set(statuses)], [200, 429]);
  assert.ok(statuses.indexOf(429) <= 120);
  await request("claude1", "/api/zone");
});

test("a zone without the key works as before, and a copy of another key locks it", async t => {
  const request = await start(t, { viewer: undefined });
  await demo(request);
  for (const route of ["/api/zone", "/api/overview"]) await request("viewer", route, undefined, 401);
  assert.equal((await request("poller", "/api/poll")).targeted.length, 1);
  const copied = await start(t, { viewer: request.tokens.poller });
  assert.deepEqual(await copied("poller", "/api/poll", undefined, 503), { error: "auth_misconfigured" });
});
