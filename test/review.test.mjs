import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { localWorker } from "./worker.mjs";

// Regression tests for an earlier code review of the board.
const projects = "/api/projects";
const poll = "/api/poll";

const offersFor = async (request, project_id) => {
  const data = await request("poller", poll);
  const pick = wakes => wakes.filter(w => w.project_id === project_id).map(w => w.agent_id);
  return { offers: pick(data.open_grab_offers), escalations: pick(data.escalations) };
};
const reg = (request, p, id, status = "idle") => request(id, p + "/agents", {
  harness: id.startsWith("claude") ? "claude" : id,
  session_id: id === "codex" ? crypto.randomUUID() : "session_test", status,
});
async function raw(request, role, path, method) {
  const headers = role ? { authorization: "Bearer " + request.tokens[role] } : {};
  const response = await fetch(new URL(path, request.origin), { method, headers });
  return { status: response.status, allow: response.headers.get("allow"), data: await response.json().catch(() => null) };
}

test("an assigned offeree keeps its full window even if it becomes sleeping mid-window", async t => {
  // 2s windows, 1s freshness: claude1 keeps its full 2s slot, then claude2 gets its full 2s slot.
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { staleSeconds: 1, windowSeconds: 2 });
  const p = projects + "/stale-mid";
  await request("admin", projects, { project_id: "stale-mid" }, 201);
  await reg(request, p, "claude1");
  await reg(request, p, "claude2");
  const row = await request("codex", p + "/posts", { to: "any", body: "task" }, 201);
  assert.deepEqual(await offersFor(request, "stale-mid"), { offers: ["claude1"], escalations: [] });
  await delay(row.created_at + 700 - Date.now());
  await request("claude2", p + "/agents/heartbeat", { status: "idle" });
  // claude1 is past staleSeconds at 1.3s, but still holds its assigned window until 2.0s.
  await delay(row.created_at + 1300 - Date.now());
  assert.deepEqual(await offersFor(request, "stale-mid"), { offers: ["claude1"], escalations: [] });
  // Repeated read-only polls do not change the outcome.
  assert.deepEqual(await offersFor(request, "stale-mid"), { offers: ["claude1"], escalations: [] });
  // At 2.3s claude2 gets its full window, and at 4.3s it escalates to CoS.
  await delay(row.created_at + 2300 - Date.now());
  assert.deepEqual(await offersFor(request, "stale-mid"), { offers: ["claude2"], escalations: [] });
  await delay(row.created_at + 4300 - Date.now());
  assert.deepEqual(await offersFor(request, "stale-mid"), { offers: [], escalations: ["cos"] });
});

test("after release a sleeping agent is scheduled after fresh agents and still gets its full turn", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { staleSeconds: 1, windowSeconds: 2 });
  const p = projects + "/stale-release";
  await request("admin", projects, { project_id: "stale-release" }, 201);
  await reg(request, p, "claude1");
  await reg(request, p, "claude2");
  const post = await request("codex", p + "/posts", { to: "any", body: "task" }, 201);
  const claim = await request("cursor", p + "/posts/" + post.id + "/claim", { lease_seconds: 30 });
  // Let claude1 go sleeping while keeping claude2 fresh before release.
  await delay(1200);
  await request("claude2", p + "/agents/heartbeat", { status: "idle" });
  const relAt = Date.now();
  await request("cursor", p + "/posts/" + post.id + "/release", { claim_epoch: claim.claim_epoch });
  // Fresh claude2 is scheduled first, then sleeping claude1 gets its full window before escalation.
  assert.deepEqual(await offersFor(request, "stale-release"), { offers: ["claude2"], escalations: [] });
  await delay(relAt + 2300 - Date.now());
  assert.deepEqual(await offersFor(request, "stale-release"), { offers: ["claude1"], escalations: [] });
  await delay(relAt + 4300 - Date.now());
  assert.deepEqual(await offersFor(request, "stale-release"), { offers: [], escalations: ["cos"] });
});

test("an expired holder's release is rejected with lease_expired like complete", async t => {
  const request = await localWorker(fn => t.after(fn));
  const p = projects + "/expired-release";
  await request("admin", projects, { project_id: "expired-release" }, 201);
  const url = p + "/posts/" + (await request("codex", p + "/posts", { to: "any", body: "task" }, 201)).id;
  const claim = await request("codex", url + "/claim", { lease_seconds: 30 });
  await request("codex", url + "/release", { claim_epoch: claim.claim_epoch, reason: "early" });
  const again = await request("codex", url + "/claim", { lease_seconds: 30 });
  await delay(again.lease_expires_at - Date.now() + 200);
  assert.equal((await request("codex", url + "/release", { claim_epoch: again.claim_epoch }, 409)).error, "lease_expired");
  assert.equal((await request("codex", url + "/complete", { claim_epoch: again.claim_epoch }, 409)).error, "lease_expired");
  const [row] = (await request("admin", p + "/posts")).posts;
  assert.equal(row.status, "claimed");
  assert.equal(row.claimed_by, "codex");
  // Admin force-release still clears an expired claim.
  await request("admin", url + "/force-release", {});
  assert.equal((await request("admin", p + "/posts")).posts[0].status, "open");
});

test("the board itself rejects every mutation once archived, even when called directly", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/direct-worker.mjs" });
  const p = projects + "/direct";
  await request("admin", projects, { project_id: "direct" }, 201);
  const direct = async (action, body, agent = "codex", expected = 200) => {
    const response = await fetch(new URL("/direct/direct/" + action, request.origin), {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-agent": agent },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, expected, action + ": " + JSON.stringify(data));
    return data;
  };
  await direct("register", { project_id: "direct", harness: "codex", session_id: crypto.randomUUID() });
  const task = await direct("post", { project_id: "direct", to: "any", body: "task" }, "claude1", 201);
  const claim = await direct("claim", { project_id: "direct", post_id: task.id }, "codex");
  await request("admin", p + "/archive", {});
  const archived = { error: "project_archived" };
  assert.deepEqual(await direct("register", { project_id: "direct", harness: "cursor" }, "cursor", 409), archived);
  assert.deepEqual(await direct("heartbeat", { project_id: "direct", status: "busy" }, "codex", 409), archived);
  assert.deepEqual(await direct("post", { project_id: "direct", to: "all", body: "late" }, "claude1", 409), archived);
  assert.deepEqual(await direct("claim", { project_id: "direct", post_id: task.id }, "cursor", 409), archived);
  assert.deepEqual(await direct("complete", { project_id: "direct", post_id: task.id, claim_epoch: claim.claim_epoch }, "codex", 409), archived);
  assert.deepEqual(await direct("release", { project_id: "direct", post_id: task.id, claim_epoch: claim.claim_epoch }, "codex", 409), archived);
  assert.deepEqual(await direct("force-release", { post_id: task.id }, "admin", 409), archived);
  // Reads still work for archived history.
  assert.equal((await direct("agents", undefined)).agents.length, 1);
  // The REST layer still rejects through the registry backstop.
  assert.equal((await request("codex", p + "/posts", { to: "all", body: "late" }, 409)).error, "project_archived");
});

test("archiving an unknown or invalid project id is 404", async t => {
  const request = await localWorker(fn => t.after(fn));
  await request("admin", projects + "/never-created/archive", {}, 404);
  await request("admin", projects + "/Bad_ID/archive", {}, 404);
});

test("a custom zone is reported by the Worker and poll endpoint", async t => {
  const request = await localWorker(fn => t.after(fn), { TRUST_ZONE: "staging_2" });
  assert.deepEqual(await request("admin", "/api/zone"), { trust_zone: "staging_2" });
  assert.equal((await request("poller", poll)).trust_zone, "staging_2");
});

for (const [label, environment, overrides] of [
  ["no named environment (default config)", null, {}],
  ["a malformed TRUST_ZONE", "zone-a", { TRUST_ZONE: "bad/zone" }],
  ["an empty TRUST_ZONE", "zone-a", { TRUST_ZONE: "" }],
]) {
  test(label + " fails closed with 503 zone_misconfigured while /health stays 200", async t => {
    const request = await localWorker(fn => t.after(fn), overrides, environment);
    for (const [role, path, body] of [["admin", projects], ["poller", poll], [null, projects], ["codex", "/mcp", {}], ["admin", "/api/zone"]]) {
      assert.deepEqual(await request(role, path, body, 503), { error: "zone_misconfigured" });
    }
    assert.deepEqual(await request(null, "/health"), { ok: true });
  });
}

for (const [label, overrides] of [
  ["leading whitespace", { codex: " padded" }],
  ["trailing whitespace", { admin: "padded " }],
  ["a comma", { poller: "one,two" }],
]) {
  test("a configured secret with " + label + " fails closed with 503 auth_misconfigured", async t => {
    const request = await localWorker(fn => t.after(fn), overrides);
    for (const [role, path] of [["admin", projects], ["poller", poll], ["claude1", "/api/zone"]]) {
      assert.deepEqual(await request(role, path, undefined, 503), { error: "auth_misconfigured" });
    }
    assert.deepEqual(await request(null, "/health"), { ok: true });
  });
}

test("known REST paths reject unsupported methods with 405 and an Allow header", async t => {
  const request = await localWorker(fn => t.after(fn));
  const p = projects + "/methods";
  await request("admin", projects, { project_id: "methods" }, 201);
  for (const [path, method, allow] of [
    ["/api/zone", "POST", "GET"], ["/api/zone", "DELETE", "GET"],
    [poll, "PUT", "GET"],
    [projects, "DELETE", "GET, POST"], [projects, "PUT", "GET, POST"],
    [p, "GET", "DELETE"], [p, "POST", "DELETE"], [p, "PUT", "DELETE"], [p, "PATCH", "DELETE"],
    [p + "/agents", "DELETE", "GET, POST"], [p + "/posts", "PATCH", "GET, POST"],
    [p + "/archive", "GET", "POST"], [p + "/agents/heartbeat", "GET", "POST"],
    [p + "/posts/1/claim", "GET", "POST"], [p + "/posts/1/complete", "DELETE", "POST"],
    [p + "/posts/1/release", "PUT", "POST"], [p + "/posts/1/force-release", "GET", "POST"],
  ]) {
    const result = await raw(request, "admin", path, method);
    assert.equal(result.status, 405, method + " " + path);
    assert.equal(result.allow, allow, method + " " + path);
    assert.deepEqual(result.data, { error: "method_not_allowed" });
  }
  // Unknown paths stay 404 whatever the method.
  for (const [path, method] of [["/api/nope", "DELETE"], [p + "/", "DELETE"], [p + "/unknown", "DELETE"], [p + "/posts/1/unknown", "GET"]]) {
    assert.equal((await raw(request, "admin", path, method)).status, 404, method + " " + path);
  }
  // Unauthenticated callers still get 401 before any method check.
  assert.equal((await raw(request, null, projects, "DELETE")).status, 401);
});

// Regression tests for the Round 1 re-reviews (Fable 5.2 and Astra 6.3) of PR #1.
const cursorOf = async (request, p, agent) =>
  (await request("admin", p + "/agents")).agents.find(a => a.agent_id === agent).last_read_seq;
const rotationOf = async (request, project_id) => {
  const data = await request("poller", poll);
  return [...data.open_grab_offers, ...data.escalations].find(w => w.project_id === project_id)?.rotation;
};

for (const release of [true, false]) {
  test("a re-offered post below the read cursor is listed in offers after " + (release ? "release" : "lease expiry"), async t => {
    const request = await localWorker(fn => t.after(fn), {}, "zone-a", { windowSeconds: 3 });
    const id = release ? "reoffer-release" : "reoffer-expiry";
    const p = projects + "/" + id;
    await request("admin", projects, { project_id: id }, 201);
    await reg(request, p, "claude1");
    await reg(request, p, "codex");
    const low = await request("claude2", p + "/posts", { to: "any", body: "low" }, 201);
    // claude1 reads (and acknowledges) the open post, then codex claims it.
    assert.deepEqual((await request("claude1", p + "/posts")).posts.map(x => x.id), [low.id]);
    assert.equal(await cursorOf(request, p, "claude1"), low.id);
    const claim = await request("codex", p + "/posts/" + low.id + "/claim", { lease_seconds: 30 });
    // A later post moves claude1's cursor further.
    const high = await request("claude2", p + "/posts", { to: "all", body: "later" }, 201);
    await request("claude1", p + "/posts");
    assert.equal(await cursorOf(request, p, "claude1"), high.id);
    const before = await rotationOf(request, id);
    if (release) await request("codex", p + "/posts/" + low.id + "/release", { claim_epoch: claim.claim_epoch });
    else await delay(claim.lease_expires_at - Date.now() + 200);
    const polled = (await request("poller", poll)).open_grab_offers.find(w => w.project_id === id);
    assert.equal(polled.agent_id, "claude1");
    assert.equal(polled.post_id, low.id);
    assert.ok(Number.isSafeInteger(polled.rotation));
    if (release) assert.notEqual(polled.rotation, before);
    // The default read returns nothing new, but the offer is visible.
    const page = await request("claude1", p + "/posts");
    assert.deepEqual(page.posts, []);
    assert.deepEqual(page.offers.map(o => [o.id, o.rotation]), [[low.id, polled.rotation]]);
    // Other agents do not see claude1's offer, and admin reads carry no offers.
    assert.deepEqual((await request("codex", p + "/posts")).offers, []);
    assert.equal((await request("admin", p + "/posts")).offers, undefined);
  });
}

test("an acknowledging read that reaches an archived board directly never advances the cursor", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/direct-worker.mjs" });
  const p = projects + "/direct-read";
  await request("admin", projects, { project_id: "direct-read" }, 201);
  const direct = async (action, body, agent = "codex") => {
    const response = await fetch(new URL("/direct/direct-read/" + action, request.origin), {
      method: "POST", headers: { "content-type": "application/json", "x-agent": agent }, body: JSON.stringify(body),
    });
    assert.ok(response.status === 200 || response.status === 201, action + " " + response.status);
    return response.json();
  };
  await direct("register", { project_id: "direct-read", harness: "codex", session_id: crypto.randomUUID() });
  await direct("post", { project_id: "direct-read", to: "all", body: "one" }, "claude1");
  await direct("post", { project_id: "direct-read", to: "all", body: "two" }, "claude1");
  assert.equal((await direct("read", { project_id: "direct-read", limit: 1 })).last_read_seq, 1);
  await request("admin", p + "/archive", {});
  const late = await direct("read", { project_id: "direct-read" });
  // Archived history stays readable, but the receipt is not written.
  assert.deepEqual(late.posts.map(x => x.id), [2]);
  assert.equal(late.last_read_seq, 1);
  assert.equal(await cursorOf(request, p, "codex"), 1);
});

for (const [label, overrides] of [
  ["an embedded space", { codex: "Bearer abc123" }],
  ["an embedded newline", { codex: "abc\ndef" }],
  ["an embedded tab", { codex: "abc\tdef" }],
  ["an embedded space as the only agent token", { codex: "abc def", claude1: undefined, claude2: undefined, cursor: undefined, cos: undefined }],
]) {
  test("a configured secret with " + label + " fails closed with 503 auth_misconfigured", async t => {
    const request = await localWorker(fn => t.after(fn), overrides);
    for (const [role, path] of [["admin", projects], ["poller", poll], ["claude1", "/api/zone"]]) {
      assert.deepEqual(await request(role, path, undefined, 503), { error: "auth_misconfigured" });
    }
    assert.deepEqual(await request(null, "/health"), { ok: true });
  });
}

test("a heartbeat during rotation never cuts later agents short or reverses elapsed turns", async t => {
  // 2s windows, 1s freshness. All three are sleeping when the post is created.
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { staleSeconds: 1, windowSeconds: 2 });
  const id = "heartbeat-stable";
  const p = projects + "/" + id;
  await request("admin", projects, { project_id: id }, 201);
  for (const agent of ["claude1", "claude2", "codex"]) await reg(request, p, agent);
  await delay(1200);
  const row = await request("cursor", p + "/posts", { to: "any", body: "task" }, 201);
  const at = ms => delay(row.created_at + ms - Date.now());
  const check = async offers => assert.deepEqual(await offersFor(request, id), { offers, escalations: [] });
  // Slots: claude1 [0,2), claude2 [2,4), codex [4,6).
  await check(["claude1"]);
  await at(2300);
  await check(["claude2"]);
  // claude2 heartbeats idle near the end of its slot; claude1 also heartbeats after its slot elapsed.
  await at(3500);
  await request("claude2", p + "/agents/heartbeat", { status: "idle" });
  await request("claude1", p + "/agents/heartbeat", { status: "idle" });
  await check(["claude2"]);
  // codex still gets its full [4,6) window and does not escalate early.
  await at(4300);
  await check(["codex"]);
  await at(5600);
  await check(["codex"]);
  await at(6300);
  assert.deepEqual(await offersFor(request, id), { offers: [], escalations: ["cos"] });
});

test("sleeping agent ahead of a fresh agent by ID is scheduled after fresh agents and still gets its turn", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { staleSeconds: 1, windowSeconds: 2 });
  const id = "mixed-roster";
  const p = projects + "/" + id;
  await request("admin", projects, { project_id: id }, 201);
  await reg(request, p, "claude1");
  await delay(1200);
  // claude1 is sleeping; claude2 is fresh.
  await reg(request, p, "claude2");
  const row = await request("cursor", p + "/posts", { to: "any", body: "task" }, 201);
  assert.deepEqual(await offersFor(request, id), { offers: ["claude2"], escalations: [] });
  await delay(row.created_at + 2300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: ["claude1"], escalations: [] });
  await delay(row.created_at + 4300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: [], escalations: ["cos"] });
});

test("newly eligible and late-registering agents after earlier windows end still get a full window", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { staleSeconds: 1, windowSeconds: 1 });
  const id = "late-joiners";
  const p = projects + "/" + id;
  await request("admin", projects, { project_id: id }, 201);
  await reg(request, p, "claude1", "idle");
  await reg(request, p, "claude2", "busy");
  const row = await request("cursor", p + "/posts", { to: "any", body: "task" }, 201);
  assert.deepEqual(await offersFor(request, id), { offers: ["claude1"], escalations: [] });
  // Wait for claude1's window to elapse and escalate.
  await delay(row.created_at + 1300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: [], escalations: ["cos"] });
  // Busy claude2 becomes idle after escalation: it gets a full 1s window.
  const idleAt = Date.now();
  await request("claude2", p + "/agents/heartbeat", { status: "idle" });
  assert.deepEqual(await offersFor(request, id), { offers: ["claude2"], escalations: [] });
  await delay(idleAt + 1300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: [], escalations: ["cos"] });
  // Unregistered codex registers late: it also gets a full 1s window.
  const regAt = Date.now();
  await reg(request, p, "codex", "idle");
  assert.deepEqual(await offersFor(request, id), { offers: ["codex"], escalations: [] });
  await delay(regAt + 1300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: [], escalations: ["cos"] });
});

test("empty-roster rotations advance a monotonic rotation generation across claim and release", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { windowSeconds: 1 });
  const id = "empty-rotation";
  const p = projects + "/" + id;
  await request("admin", projects, { project_id: id }, 201);
  // No eligible agents registered: post escalates immediately with rotation >= 1.
  const post = await request("codex", p + "/posts", { to: "any", body: "task" }, 201);
  const first = (await request("poller", poll)).escalations.find(w => w.project_id === id && w.post_id === post.id);
  assert.ok(first && first.rotation >= 1);
  // Claim and release while roster remains empty: rotation must strictly increase.
  const claim = await request("cursor", p + "/posts/" + post.id + "/claim", { lease_seconds: 60 });
  await request("cursor", p + "/posts/" + post.id + "/release", { claim_epoch: claim.claim_epoch });
  const second = (await request("poller", poll)).escalations.find(w => w.project_id === id && w.post_id === post.id);
  assert.ok(second && second.rotation > first.rotation);
});

test("targeted poll entries include the recipient's last_read_seq", async t => {
  const request = await localWorker(fn => t.after(fn));
  const id = "targeted-receipt";
  const p = projects + "/" + id;
  await request("admin", projects, { project_id: id }, 201);
  await reg(request, p, "claude1");
  const p1 = await request("codex", p + "/posts", { to: "claude1", body: "first" }, 201);
  const poll1 = (await request("poller", poll)).targeted.find(w => w.project_id === id && w.agent_id === "claude1");
  assert.equal(poll1.last_read_seq, 0);
  await request("claude1", p + "/posts");
  const p2 = await request("codex", p + "/posts", { to: "claude1", body: "second" }, 201);
  const poll2 = (await request("poller", poll)).targeted.find(w => w.project_id === id && w.agent_id === "claude1");
  assert.equal(poll2.max_post_seq, p2.id);
  assert.equal(poll2.last_read_seq, p1.id);
});

test("after a quiet period longer than the freshness window, sleeping agents still rotate offers", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { staleSeconds: 1, windowSeconds: 2 });
  const id = "sleeping";
  const p = projects + "/" + id;
  await request("admin", projects, { project_id: id }, 201);
  for (const agent of ["claude1", "claude2"]) await reg(request, p, agent);
  await delay(1300);
  const row = await request("cursor", p + "/posts", { to: "any", body: "task" }, 201);
  assert.deepEqual(await offersFor(request, id), { offers: ["claude1"], escalations: [] });
  await delay(row.created_at + 2300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: ["claude2"], escalations: [] });
  await delay(row.created_at + 4300 - Date.now());
  assert.deepEqual(await offersFor(request, id), { offers: [], escalations: ["cos"] });
});

test("MCP instructions explain paging with since_seq, the offers reserve and MCP result size", async t => {
  const request = await localWorker(fn => t.after(fn));
  const init = await request("claude1", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.match(init.result.instructions, /ack: false/);
  assert.match(init.result.instructions, /offers array/);
  const list = await request("claude1", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const read = list.result.tools.find(tool => tool.name === "board_read");
  assert.match(read.description, /since_seq/);
  assert.match(read.description, /offers/);
  assert.match(read.description, /one eighth.*2560 bytes.*2\.5 KiB/i);
  assert.match(read.description, /content\[0\]\.text.*structuredContent.*2\.1.*2\.9.*max_bytes/);
});

test("a preview read repeats the first page until since_seq advances", async t => {
  const request = await localWorker(fn => t.after(fn));
  const p = projects + "/preview-pages";
  await request("admin", projects, { project_id: "preview-pages" }, 201);
  for (let i = 0; i < 101; i++) await request("codex", p + "/posts", { to: "all", body: "n" + i }, 201);
  const preview = p + "/posts?ack=false&max_bytes=262144";
  const first = await request("claude1", preview);
  const again = await request("claude1", preview);
  assert.equal(first.posts.length, 100);
  assert.equal(first.has_more, true);
  assert.deepEqual(again.posts.map(x => x.id), first.posts.map(x => x.id));
  const next = await request("claude1", preview + "&since_seq=" + first.posts.at(-1).id);
  assert.deepEqual(next.posts.map(x => x.id), [101]);
  assert.equal(next.has_more, false);
});

test("a pre-existing board without the rotation column migrates on upgrade and serves polls, reads and claims", async t => {
  const { mkdtemp, rm, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "board-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stops = [];
  const start = () => localWorker(fn => stops.push(fn), {}, "zone-a", { windowSeconds: 60, dir });
  const stop = async () => { for (const fn of stops.splice(0)) await fn(); };
  const p = projects + "/upgrade";

  let request = await start();
  await request("admin", projects, { project_id: "upgrade" }, 201);
  await reg(request, p, "codex");
  await reg(request, p, "claude1");
  const grab = await request("codex", p + "/posts", { to: "any", body: "grab" }, 201);
  const directed = await request("codex", p + "/posts", { to: "claude1", body: "directed" }, 201);
  await stop();

  // Rewrite storage to the schema used before rotation existed.
  const boardDir = join(dir, ".wrangler/state/v3/do/agent-board-zone-a-ProjectBoard");
  let rewritten = 0;
  for (const file of await readdir(boardDir)) {
    if (!file.endsWith(".sqlite") || file === "metadata.sqlite") continue;
    const db = new DatabaseSync(join(boardDir, file));
    const columns = db.prepare("PRAGMA table_info(posts)").all().map(c => c.name);
    if (columns.includes("rotation")) {
      db.exec("ALTER TABLE posts DROP COLUMN rotation");
      rewritten++;
    }
    db.close();
  }
  assert.equal(rewritten, 1);

  request = await start();
  const polled = await request("poller", poll);
  assert.ok(polled.open_grab_offers.some(w => w.project_id === "upgrade" && w.post_id === grab.id));
  assert.ok(polled.targeted.some(w => w.project_id === "upgrade" && w.agent_id === "claude1"));
  const read = await request("claude1", p + "/posts?ack=false");
  assert.ok(read.posts.some(x => x.id === directed.id));
  assert.ok(Array.isArray(read.offers));
  const claim = await request("claude1", p + `/posts/${grab.id}/claim`, { lease_seconds: 60 });
  assert.equal(claim.renewed, false);
  const renew = await request("claude1", p + `/posts/${grab.id}/claim`, { lease_seconds: 60 });
  assert.equal(renew.renewed, true);
  await request("claude1", p + `/posts/${grab.id}/release`, { claim_epoch: claim.claim_epoch, reason: "test" });
  const again = await request("claude1", p + `/posts/${grab.id}/claim`, { lease_seconds: 60 });
  assert.equal(again.claim_epoch, claim.claim_epoch + 1);
  await stop();

  // The migration is idempotent across restarts.
  request = await start();
  assert.ok((await request("poller", poll)).targeted.some(w => w.project_id === "upgrade"));
  await stop();
  for (const file of await readdir(boardDir)) {
    if (!file.endsWith(".sqlite") || file === "metadata.sqlite") continue;
    const db = new DatabaseSync(join(boardDir, file));
    const columns = db.prepare("PRAGMA table_info(posts)").all().map(c => c.name);
    assert.equal(columns.filter(c => c === "rotation").length, 1);
    db.close();
  }
});
