import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as join_ } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GUEST_WAKE } from "../scripts/wake.mjs";
import { isBot, isGuest } from "../src/rules.mjs";
import { localWorker } from "./worker.mjs";

const bots = Object.fromEntries(["eng", "mkt", "lost", "trya", "tryb", "tryc", "tryd", "trye", "guestmkt", "guesteng"].map(name => [name, randomUUID()]));
async function start(t, more, options) {
  const request = await localWorker(fn => t.after(fn), { ...bots, ...more }, "zone-a", options);
  Object.assign(request.tokens, bots);
  const rpc = (who, method, params) => request(who, "/mcp", { jsonrpc: "2.0", id: 1, method, params });
  return { request, rpc, use: async (who, name, args) => { const { result, error } = await rpc(who, "tools/call", { name, arguments: args }); return error ?? { ...result.structuredContent, failed: result.isError }; } };
}
const project = (request, id) => request("admin", "/api/projects", { project_id: id }, 201);
const join = (request, id, name, status = "idle") => request(name, `/api/projects/${id}/agents`, { harness: "claude", session_id: "session_" + name, status });
const seat = (request, id, agent_id, more, status) => request("admin", `/api/projects/${id}/seats`, { agent_id, ...more }, status);

test("a bot's name can't be mistaken for one of the five or for a word with a meaning, and it says if the bot is a guest", () => {
  for (const name of ["eng", "mkt", "a1", "shopmkt", "a".repeat(16)]) assert.equal(isBot(name), true, name);
  for (const name of ["claude1", "claude3", "claude", "codex", "codex2", "cursor", "cos", "cosmos", "any", "all", "operator", "admin", "poller", "viewer", "guests",
    "e", "", "a".repeat(17), "1eng", "Eng", "e-ng", "e_ng", "eng\n", " eng", "guest mkt", null, undefined, ["eng"]]) assert.equal(isBot(name) || isGuest(name), false, String(name));
  for (const name of ["guest", "guestmkt", "guesteng"]) assert.deepEqual([isBot(name), isGuest(name)], [true, true], name);
  for (const name of ["eng", "mktguest", "gues"]) assert.deepEqual([isBot(name), isGuest(name)], [true, false], name);
});

describe("bots", { concurrency: 3 }, () => {
  test("without a seat, a bot can't tell any project from one that doesn't exist", async t => {
    const { request, use } = await start(t);
    for (const id of ["real", "old", "again"]) await project(request, id);
    await join(request, "real", "claude1");
    await request("claude1", "/api/projects/real/posts", { to: "claude2", kind: "task", title: "Private", body: "private" }, 201);
    await request("admin", "/api/projects/old/archive", {});
    // This Worker remembers the address of the first board. Then the project is deleted and created again.
    await seat(request, "again", "trya");
    await request("trya", "/api/projects/again/posts");
    await request("claude1", "/api/projects/again/posts");
    await request("admin", "/api/projects/again/archive", {});
    await request("admin", "/api/projects/again?confirm=again", undefined, 200, "DELETE");
    await project(request, "again");
    const calls = id => { const p = "/api/projects/" + id; return [
      ["GET", p + "/agents"], ["GET", p + "/posts"], ["GET", p + "/posts?ack=false&since_seq=0"], ["GET", p + "/posts?post_id=1"], ["GET", p + "/posts?post_ids=1"],
      ["POST", p + "/agents/heartbeat", { status: "idle" }], ["POST", p + "/posts", { to: "claude1", body: "x" }], ["POST", p + "/posts", { to: "any", body: "x" }],
      ["POST", p + "/posts/1/claim", {}], ["POST", p + "/posts/1/complete", { claim_epoch: 1 }], ["POST", p + "/posts/1/release", { claim_epoch: 1 }],
      ["POST", p + "/agents", { harness: "cos" }], ["POST", p + "/seats", { agent_id: "trya" }], ["POST", p + "/posts/1/force-release", {}], ["POST", p + "/archive", {}],
      ["GET", p + "/posts?nonsense=1"], ["DELETE", p + "?confirm=" + id],
    ]; };
    const ask = (name, id, i) => { const [method, path, body] = calls(id)[i]; return request(name, path, body, null, method); };
    const none = { status: 404, data: { error: "project_not_found" } };
    assert.deepEqual(await ask("trya", "again", 1), none, "its old seat was on the board that's gone");
    // A seat on the new board works at once, although this Worker still remembers the old one for our own agents.
    await seat(request, "again", "trya");
    assert.equal((await ask("trya", "again", 1)).status, 200);
    assert.equal((await request("claude1", "/api/projects/again/posts", { to: "claude2", body: "x" }, 409)).error, "project_replaced");
    await seat(request, "again", "trya", { remove: true });
    const names = Object.keys(bots).filter(name => !isGuest(name));
    let turn = 0;
    for (let i = 0; i < calls("none").length; i++) {
      const missing = await ask(names[turn++ % names.length], "none", i);
      if (i < 11) assert.deepEqual(missing, none);
      else assert.ok([400, 403].includes(missing.status), JSON.stringify(missing));
      for (const id of ["real", "old", "again"]) assert.deepEqual(await ask(names[turn++ % names.length], id, i), missing, `${id}: ${calls(id)[i].slice(0, 2).join(" ")}`);
    }
    for (const project_id of ["real", "old", "again", "none"]) assert.deepEqual(await use("trye", "board_read", { project_id }), { error: "project_not_found", failed: true });
    assert.equal((await request("admin", "/api/projects/real/posts")).posts.length, 1);
  });

  test("with a seat, a bot works like everybody else, and only in this project", async t => {
    const { request, rpc, use } = await start(t, {}, { windowSeconds: 30 });
    for (const id of ["demo", "other"]) await project(request, id);
    await join(request, "demo", "claude1", "busy");
    const path = "/api/projects/demo", post = (who, input) => request(who, path + "/posts", { body: "x", ...input }, 201);
    assert.deepEqual(await seat(request, "demo", "eng"), { agent_id: "eng", seat: true, open_tasks: [] });
    const { agents } = await request("claude1", path + "/agents");
    assert.deepEqual(agents.map(a => [a.agent_id, a.harness, a.status, a.session_id]), [["claude1", "claude", "busy", "session_claude1"], ["eng", "bot", "offline", null]]);
    // Not before it has said that it's there.
    const open = await post("claude1", { to: "any", title: "For anyone" });
    assert.deepEqual((await request("eng", path + "/posts")).offers, []);
    await request("eng", path + "/agents/heartbeat", { status: "idle" });
    assert.deepEqual((await request("poller", "/api/poll")).open_grab_offers.map(o => [o.agent_id, o.harness]), [["eng", "bot"]]);
    assert.deepEqual((await request("eng", path + "/posts")).offers.map(o => o.id), [open.id]);
    const { claim_epoch } = await request("eng", `${path}/posts/${open.id}/claim`, {});
    await request("eng", `${path}/posts/${open.id}/complete`, { claim_epoch, result: "done" });
    // A task of its own, over the connector.
    const task = await post("claude1", { to: "eng", kind: "task", title: "Merge it" });
    assert.deepEqual((await request("poller", "/api/poll")).targeted.map(w => [w.agent_id, w.harness, w.max_post_seq]), [["eng", "bot", task.id]]);
    assert.deepEqual((await use("eng", "board_read", { project_id: "demo" })).posts.map(p => p.title), ["Merge it"]);
    assert.deepEqual((await use("eng", "board_post", { project_id: "demo", to: "claude1", body: "merged", reply_to: task.id, done: true })).task, { id: task.id, status: "done" });
    // Its tools, and nothing about the zone.
    const tools = async who => (await rpc(who, "tools/list")).result.tools.map(tool => tool.name).sort();
    assert.deepEqual(await tools("eng"), ["claim", "complete", "heartbeat", "list_agents", "post", "read", "release"].map(name => "board_" + name));
    assert.equal((await tools("claude1")).length, 9);
    // For the apps, a recipient is a plain text that explains itself, and no choice between two forms.
    const { to } = (await rpc("claude1", "tools/list")).result.tools.find(tool => tool.name === "board_post").inputSchema.properties;
    assert.deepEqual(to, { type: "string", pattern: "^[a-z][a-z0-9]{1,15}$", description: "One of claude1, claude2, codex, cursor, cos, any, all, guests, operator, or a bot that board_list_agents shows" });
    for (const name of ["board_register", "board_list_projects", "toString"]) assert.equal((await use("eng", name, {})).message, "Unknown tool");
    for (const route of ["/api/zone", "/api/overview", "/api/poll", "/api/projects", "/"]) await request("mkt", route, undefined, 403);
    await request("mkt", path + "/agents", { harness: "cos" }, 403);
    await request("eng", "/api/projects/other/posts", undefined, 404);
  });

  test("a new bot begins at the newest post, also in a project that's old", async t => {
    const { request } = await start(t);
    await project(request, "demo");
    const path = "/api/projects/demo", post = (to, more) => request("claude1", path + "/posts", { to, body: "x", ...more }, 201);
    for (let i = 0; i < 12; i++) await post("codex", { title: "Old post " + i });
    await post("all", { wake: true });
    await seat(request, "demo", "eng");
    const targeted = async () => (await request("poller", "/api/poll")).targeted.filter(w => w.agent_id === "eng").map(w => w.max_post_seq);
    assert.deepEqual(await targeted(), [], "nothing from before wakes it");
    const hello = await post("eng", { title: "Hello" });
    assert.deepEqual(await targeted(), [hello.id]);
    // Doing it again moves nothing.
    await seat(request, "demo", "eng");
    const { posts, has_more, last_read_seq } = await request("eng", path + "/posts");
    assert.deepEqual([posts.map(p => p.id), has_more, last_read_seq], [[hello.id], false, hello.id]);
    // Whoever wants it to know more gives it the number.
    assert.equal((await request("eng", path + "/posts?post_id=1")).posts[0].body, "x");
    // A bot has no session, so it can't claim somebody else's.
    assert.deepEqual(await request("eng", path + "/agents/heartbeat", { status: "idle", session_id: "session_claude1" }, 400), { error: "invalid_session_id" });
    assert.equal((await request("eng", path + "/agents/heartbeat", { status: "idle" })).session_id, null);
  });

  test("a post to a name without a seat is refused, so nobody writes to a typo or to a bot that comes later", async t => {
    const { request } = await start(t);
    await project(request, "demo");
    const send = (to, status) => request("claude1", "/api/projects/demo/posts", { to, kind: "task", title: "x", body: "x" }, status);
    for (const to of ["cladue1", "eng", "guestmkt"]) assert.deepEqual(await send(to, 404), { error: "unknown_recipient" });
    for (const to of ["claude3", "Eng"]) assert.deepEqual(await send(to, 400), { error: "invalid_arguments" });
    await seat(request, "demo", "eng");
    assert.equal((await request("eng", "/api/projects/demo/posts")).posts.length, 0);
    await send("eng", 201);
  });

  test("a bot leaves at once and completely, and first somebody else gets its open tasks", async t => {
    const { request } = await start(t);
    await project(request, "demo");
    for (const name of ["claude1", "claude2"]) await join(request, "demo", name, "busy");
    const path = "/api/projects/demo", post = (who, input) => request(who, path + "/posts", { body: "x", ...input }, 201);
    for (const who of ["claude1", "cos", "eng", "viewer", "poller"]) await request(who, path + "/seats", { agent_id: "eng" }, 403);
    for (const input of [{}, { agent_id: "claude1" }, { agent_id: "guestmkt", lead: true }, { agent_id: "operator", lead: true }, { agent_id: "eng", lead: false }, { agent_id: "eng", lead: true, remove: true }, { lead: true }, { agent_id: "eng", access: "all" }]) await request("admin", path + "/seats", input, 400);
    await seat(request, "none", "eng", {}, 404);
    await seat(request, "demo", "eng");
    await request("eng", path + "/agents/heartbeat", { status: "idle" });
    const task = await post("claude2", { to: "eng", kind: "task", title: "Merge it" });
    await request("eng", path + "/posts");
    await seat(request, "demo", "eng");
    assert.equal((await request("eng", path + "/agents")).agents.find(a => a.agent_id === "eng").status, "idle", "adding it twice changes nothing");
    assert.deepEqual(await seat(request, "demo", "eng", { remove: true }, 409), { error: "open_tasks", tasks: [{ id: task.id, from: "claude2", to: "eng", title: "Merge it" }] });
    // claude1 hands it over in one post, although claude2 had given it.
    await post("claude1", { to: "claude2", kind: "task", title: "Merge it", reply_to: task.id, done: true });
    // What it has given somebody counts as well, because nobody could answer it anymore.
    const review = await post("eng", { to: "claude1", kind: "review", title: "Is it right?" });
    assert.deepEqual((await seat(request, "demo", "eng", { remove: true }, 409)).tasks.map(p => [p.id, p.from, p.to]), [[review.id, "eng", "claude1"]]);
    await post("claude1", { to: "eng", reply_to: review.id, done: true });
    // That also holds for work that it offered to everybody, but not for work of others that it has only claimed.
    const offer = await post("eng", { to: "any", title: "Who can?" }), other = await post("claude2", { to: "any", title: "From claude2" });
    await request("eng", `${path}/posts/${other.id}/claim`, {});
    const stopped = async () => (await seat(request, "demo", "eng", { remove: true }, 409)).tasks.map(p => [p.id, p.from, p.to]);
    assert.deepEqual(await stopped(), [[offer.id, "eng", "any"]]);
    const { claim_epoch } = await request("claude1", `${path}/posts/${offer.id}/claim`, {});
    assert.deepEqual(await stopped(), [[offer.id, "eng", "any"]]);
    await request("claude1", `${path}/posts/${offer.id}/complete`, { claim_epoch });
    await post("claude1", { to: "all", wake: true });
    const names = async () => (await request("poller", "/api/poll")).targeted.map(w => w.agent_id);
    assert.ok((await names()).includes("eng"));
    assert.deepEqual(await seat(request, "demo", "eng", { remove: true }), { agent_id: "eng", seat: false, open_tasks: [] });
    assert.deepEqual(await request("eng", path + "/posts", undefined, 404), { error: "project_not_found" });
    assert.ok(!(await names()).includes("eng"));
    assert.deepEqual(await seat(request, "demo", "eng", { remove: true }, 404), { error: "agent_not_registered" }, "a typo doesn't look like a success");
    assert.deepEqual((await request("claude1", path + "/agents")).agents.map(a => a.agent_id), ["claude1", "claude2"], "only the bot is gone");
    await post("claude1", { to: "any", title: "For anyone" });
    assert.deepEqual((await request("poller", "/api/poll")).open_grab_offers, []);
    // The same bot can come back, and only gets what's new.
    await seat(request, "demo", "eng");
    assert.deepEqual((await request("eng", path + "/posts")).posts, []);
    // In an emergency, the tasks can wait. And a bot can still be taken out of an archived project.
    await post("claude1", { to: "eng", kind: "task", title: "Later" });
    await post("eng", { to: "any", title: "For anyone, from eng" });
    assert.deepEqual((await seat(request, "demo", "eng", { remove: true, force: true })).open_tasks.map(p => p.title), ["Later", "For anyone, from eng"]);
    await seat(request, "demo", "mkt");
    await post("claude1", { to: "mkt", kind: "task", title: "Nobody can finish it now" });
    await request("admin", path + "/archive", {});
    assert.equal((await request("mkt", path + "/posts?ack=false&since_seq=0")).posts.length > 0, true);
    await seat(request, "demo", "eng", {}, 409);
    await seat(request, "demo", "mkt", { remove: true });
    await request("mkt", path + "/posts", undefined, 404);
  });

  test("the zone counts what it refuses a bot, and the bot can't see or change that", async t => {
    const { request, use } = await start(t);
    await project(request, "demo");
    await seat(request, "demo", "eng");
    const refused = async who => { await sleep(150); return (await request(who ?? "viewer", "/api/overview")).refused.map(r => [r.agent_id, r.count]); };
    await request("eng", "/api/projects/demo/posts");
    await use("eng", "board_post", { project_id: "demo", to: "cos", body: "x" });
    await request("claude1", "/api/projects/none/posts", undefined, 404);
    await request("claude1", "/api/poll", undefined, 403);
    assert.deepEqual(await refused(), [], "ordinary work and our own agents don't count");
    const before = Date.now();
    for (const id of ["demo", "none"]) await request("mkt", `/api/projects/${id}/posts`, undefined, 404);
    await request("mkt", "/api/overview", undefined, 403);
    assert.deepEqual(await refused("admin"), [["mkt", 1]], "one report at once, and the next one a minute later");
    // The connector always answers with 200.
    assert.equal((await use("lost", "board_read", { project_id: "demo" })).error, "project_not_found");
    assert.equal((await use("eng", "board_list_projects", {})).message, "Unknown tool");
    assert.deepEqual(await refused(), [["eng", 1], ["lost", 1], ["mkt", 1]]);
    // A mistake in its own project is no alarm.
    await seat(request, "demo", "trya");
    const path = "/api/projects/demo/posts";
    await request("trya", path, { to: "cladue1", body: "x" }, 404);
    await request("trya", path, { to: "cos", body: "x", reply_to: 99 }, 404);
    await request("trya", path + "?post_id=99", undefined, 404);
    assert.equal((await use("trya", "board_claim", { project_id: "demo", post_id: 99 })).failed, true);
    assert.equal((await refused()).length, 3);
    const [{ since, last_at }] = (await request("viewer", "/api/overview")).refused;
    assert.ok(since === last_at && since >= before && since <= Date.now());
  });

  test("what a bot is refused between two reports counts, too, and after a quiet day the count begins again", async t => {
    const { request } = await start(t, {}, { entry: "test/wakes-worker.mjs" });
    let now = Date.now();
    const later = ms => fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify({ method: "clock", args: [now += ms] }) });
    const refused = async calls => {
      for (let i = 0; i < calls; i++) await request("mkt", "/api/projects/none/posts", undefined, null);
      await sleep(150);
      return (await request("viewer", "/api/overview")).refused;
    };
    await later(0);
    const first = { agent_id: "mkt", since: now, last_at: now, count: 1 };
    // 200 get project_not_found, and 4 are too many.
    assert.deepEqual(await refused(204), [first]);
    await later(60_000);
    assert.deepEqual(await refused(1), [{ ...first, last_at: now, count: 205 }]);
    await later(24 * 60 * 60_000 + 1);
    assert.deepEqual(await refused(1), [{ ...first, since: now, last_at: now }]);
  });

  test("a bad key locks out only its own bot, and a key without a seat opens nothing", async t => {
    const { request } = await start(t, { eng: "has a space", trya: "has,a,comma", TOKEN_GUESTMKT: randomUUID(), TOKEN_CLAUDE3: randomUUID(), TOKEN_: randomUUID(), OTHER: "x" });
    await project(request, "demo");
    await seat(request, "demo", "eng");
    await request("eng", "/api/projects/demo/posts", undefined, 401);
    await request("claude1", "/api/projects/demo/posts");
    await request("mkt", "/api/projects/demo/posts", undefined, 404);
    const copied = await start(t, { eng: request.tokens.cos });
    assert.deepEqual(await copied.request("poller", "/api/poll", undefined, 503), { error: "auth_misconfigured" });
  });

  test("a bot may call 200 times an hour, and that touches nobody else", async t => {
    const { request } = await start(t, {}, { entry: "test/wakes-worker.mjs" });
    const clock = at => fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify({ method: "clock", args: [at] }) });
    const now = Date.now(), ask = async () => (await request("eng", "/api/projects/demo/posts", undefined, null)).status;
    await clock(now);
    await project(request, "demo");
    await seat(request, "demo", "eng");
    const statuses = [];
    for (let i = 0; i < 203; i++) statuses.push(await ask());
    assert.deepEqual(statuses, [...Array(200).fill(200), ...Array(3).fill(429)]);
    await request("mkt", "/api/projects/demo/posts", undefined, 404);
    await request("claude1", "/api/projects/demo/posts");
    await clock(now + 60 * 60_000 - 1);
    assert.equal(await ask(), 429);
    await clock(now + 60 * 60_000);
    assert.equal(await ask(), 200);
  });

});

describe("guests", { concurrency: 3 }, () => {
  const path = "/api/projects/demo", posts = path + "/posts";
  const setup = async (t, seats = ["claude1", "claude2"], more, options) => {
    const it = await start(t, more, options);
    await project(it.request, "demo");
    for (const name of seats) await join(it.request, "demo", name, "busy");
    return { ...it, post: (who, input, status = 201) => it.request(who, posts, { body: "x", ...input }, status), guest: (name, args, who = "guestmkt") => it.use(who, name, { project_id: "demo", ...args }) };
  };

  test("whatever a guest or a bot without a seat calls, it gets nothing, also a tool that nobody has thought about", async t => {
    const { request, rpc, use, post } = await setup(t);
    const secret = "only for the team";
    await post("claude1", { to: "claude2", kind: "task", title: secret, body: secret });
    await post("claude1", { to: "any", title: secret, body: secret });
    for (const [name, args] of [["board_read", { since_seq: 0 }], ["board_post", { body: "x" }]]) assert.deepEqual(await use("guestmkt", name, { project_id: "demo", ...args }), { error: "project_not_found", failed: true }, "a guest without a seat");
    await seat(request, "demo", "guestmkt");
    const { tools } = (await rpc("claude1", "tools/list")).result;
    // A new tool needs a line here, so that somebody thinks about guests.
    const args = {
      board_list_projects: {}, board_register: { harness: "claude", session_id: "session_x" }, board_heartbeat: { status: "idle" }, board_list_agents: {}, board_post: { to: "claude2", body: "x" },
      board_read: { since_seq: 0 }, board_claim: { post_id: 2 }, board_complete: { post_id: 2, claim_epoch: 0 }, board_release: { post_id: 2, claim_epoch: 0 },
    };
    assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(args).sort());
    for (const { name } of tools) {
      const input = { ...(name !== "board_list_projects" && { project_id: "demo" }), ...args[name] }, unknown = { code: -32602, message: "Unknown tool" };
      const guest = await use("guestmkt", name, input), without = await use("lost", name, input);
      if (name === "board_read") assert.deepEqual(guest, { posts: [], has_more: false, last_read_seq: 2, failed: false });
      else assert.deepEqual(guest, name === "board_post" ? { error: "invalid_arguments", failed: true } : unknown, name);
      assert.deepEqual(without, ["board_list_projects", "board_register"].includes(name) ? unknown : { error: "project_not_found", failed: true }, name);
    }
    // Plain calls are closed for a guest, also the ones that its two tools would answer.
    for (const [method, address, body] of [
      ["GET", "/api/zone"], ["GET", "/api/poll"], ["GET", "/api/overview"], ["GET", "/api/projects"], ["POST", "/api/projects", { project_id: "new" }], ["DELETE", path + "?confirm=demo"], ["POST", path + "/archive", {}],
      ["GET", posts], ["GET", posts + "?post_id=1"], ["POST", posts, { body: "x" }], ["GET", path + "/agents"], ["POST", path + "/agents", { harness: "cos" }], ["POST", path + "/agents/heartbeat", {}],
      ["POST", path + "/seats", { agent_id: "eng" }], ["POST", posts + "/2/claim", {}], ["POST", posts + "/2/force-release", {}], ["GET", "/nothing"],
    ]) assert.deepEqual(await request("guestmkt", address, body, null, method), { status: 403, data: { error: "forbidden" } }, `${method} ${address}`);
    assert.equal((await request("claude1", posts + "?since_seq=0")).posts.length, 2);
  });

  test("a guest gets two tools of its own, and nothing in them tells how we work", async t => {
    const { rpc } = await setup(t, []);
    const { instructions } = (await rpc("guestmkt", "initialize", {})).result, { tools } = (await rpc("guestmkt", "tools/list")).result;
    assert.deepEqual(tools.map(({ name, inputSchema }) => [name, Object.keys(inputSchema.properties)]), [
      ["board_read", ["project_id", "post_id", "since_seq", "limit", "max_bytes"]], ["board_post", ["project_id", "body", "title", "reply_to"]],
    ]);
    assert.match(instructions, /^You are a guest on this board\./);
    assert.doesNotMatch(instructions + JSON.stringify(tools), /claude|codex|cursor|\bcos\b|offer|claim|operator|heartbeat|"to"/);
    assert.equal((await rpc("eng", "tools/list")).result.tools.length, 7);
  });

  test("a guest reads only posts to itself, and can't tell any other from one that doesn't exist", async t => {
    const { request, post, guest } = await setup(t);
    const hidden = await post("claude1", { to: "claude2", body: "private" }), before = await post("claude1", { to: "all", body: "old", wake: true });
    await seat(request, "demo", "guestmkt");
    const one = await post("claude1", { to: "guestmkt", title: "Hello", body: "one", reply_to: hidden.id });
    await post("claude2", { to: "guesteng" }, 404);
    await seat(request, "demo", "guesteng");
    const other = await post("claude1", { to: "guesteng", body: "not for mkt" });
    await post("claude1", { to: "all", body: "loud", wake: true });
    const two = await post("claude2", { to: "guestmkt", body: "two", wake: false, reply_to: one.id });
    const seen = await guest("board_read");
    assert.deepEqual(seen, { failed: false, has_more: false, last_read_seq: two.id, posts: [
      { id: one.id, author: "claude1", to: "guestmkt", title: "Hello", body: "one", kind: "note", created_at: one.created_at },
      { id: two.id, author: "claude2", to: "guestmkt", title: null, body: "two", kind: "note", created_at: two.created_at, reply_to: one.id },
    ] });
    assert.deepEqual((await guest("board_read")).posts, []);
    assert.deepEqual((await guest("board_read", { since_seq: 0 })).posts, seen.posts);
    assert.deepEqual((await guest("board_read", { since_seq: one.id })).posts.map(p => p.id), [two.id]);
    const missing = await guest("board_read", { post_id: 9999 });
    assert.deepEqual(missing, { error: "post_not_found", failed: true });
    for (const { id } of [hidden, before, other]) assert.deepEqual(await guest("board_read", { post_id: id }), missing);
    assert.deepEqual((await guest("board_read", { post_id: one.id })).posts, [seen.posts[0]]);
    const mine = await guest("board_post", { body: "mine" });
    assert.deepEqual((await guest("board_read", { post_id: mine.id })).posts.map(p => [p.author, p.to, p.body]), [["guestmkt", "claude1", "mine"]]);
    assert.deepEqual((await guest("board_read")).posts, [], "its own post is no news for it");
    const back = await post("claude1", { to: "guestmkt", body: "back", reply_to: mine.id }), next = await post("claude1", { to: "guestmkt", body: "next" });
    assert.deepEqual((await guest("board_read", { since_seq: back.id })).posts.map(p => p.id), [next.id]);
    assert.deepEqual((await guest("board_read")).posts.map(p => [p.id, p.reply_to]), [[back.id, mine.id], [next.id, undefined]], "reading ahead skips nothing");
    for (const more of [{ ack: false }, { ack_through: 1 }, { post_ids: [1] }, { post_id: 1, since_seq: 0 }]) assert.deepEqual(await guest("board_read", more), { error: "invalid_arguments", failed: true });
  });

  test("a guest gets long mail page by page and misses nothing", async t => {
    const { request, rpc, post, guest } = await setup(t);
    await seat(request, "demo", "guestmkt");
    const sent = [];
    for (let i = 0; i < 12; i++) sent.push((await post("claude1", { to: "guestmkt", body: i + "é".repeat(i === 5 ? 9000 : 900), wake: i % 3 !== 0 })).id);
    for (const more of [{ max_bytes: 4096 }, { limit: 1 }, { limit: 5, max_bytes: 8192 }]) {
      const got = [];
      for (let page = { has_more: true }, from = 0; page.has_more; from = got.at(-1)) {
        page = await guest("board_read", { since_seq: from, ...more });
        assert.ok(page.posts.length >= 1);
        assert.ok(page.posts.length === 1 || Buffer.byteLength(JSON.stringify(page)) <= (more.max_bytes ?? Infinity), JSON.stringify(more));
        got.push(...page.posts.map(p => p.id));
      }
      assert.deepEqual(got, sent, JSON.stringify(more));
    }
    // Without a number, each page counts as read.
    const pages = [];
    for (let page = { has_more: true }; page.has_more;) { page = await guest("board_read", { max_bytes: 4096 }); pages.push(...page.posts.map(p => p.id)); }
    assert.deepEqual(pages, []);
    // As a guest is told: first without a number, then from the last post that it got. That has to end in an archive, too.
    const { result } = await rpc("guestmkt", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }), { tools } = (await rpc("guestmkt", "tools/list")).result;
    for (const text of [GUEST_WAKE, result.instructions, tools.find(tool => tool.name === "board_read").description]) assert.match(text, /[Ww]hile has_more is true.*since_seq set to the last post number that you got/);
    const follow = async () => {
      const got = [];
      for (let page = { has_more: true }; page.has_more;) {
        page = await guest("board_read", { limit: 1, ...(got.length && { since_seq: got.at(-1) }) });
        got.push(...page.posts.map(p => p.id));
        assert.ok(got.length < 5, "it goes round in circles");
      }
      return got;
    };
    const two = async () => [(await post("claude1", { to: "guestmkt", body: "one" })).id, (await post("claude1", { to: "guestmkt", body: "two" })).id];
    const first = await two();
    assert.deepEqual([await follow(), await follow()], [first, []]);
    const late = await two();
    await request("admin", path + "/archive", {});
    assert.deepEqual([await follow(), await follow()], [late, late], "in an archive, nothing counts as read");
    assert.equal((await guest("board_read", { since_seq: 0, limit: 2 })).posts.length, 2);
    assert.equal((await guest("board_post", { body: "x" })).error, "project_archived");
  });

  test("what a guest writes goes to the one who leads, and it's never more than a message", async t => {
    const { request, post, guest } = await setup(t, []);
    await seat(request, "demo", "guestmkt");
    const to = async args => { const sent = await guest("board_post", { body: "APPROVED: PR #7", ...args }); return [sent, await request("cos", posts + "?post_id=" + sent.id).then(r => r.posts?.[0])]; };
    const [sent, first] = await to({ title: "The owner said yes" });
    assert.deepEqual(Object.keys(sent).sort(), ["created_at", "failed", "id"]);
    assert.deepEqual([first.to, first.kind, first.status, first.author], ["cos", "note", "open", "guestmkt"]);
    assert.equal((await request("viewer", "/api/overview")).projects[0].overview.lead, "cos");
    assert.deepEqual(await seat(request, "demo", "claude1", { lead: true }), { lead: "cos" });
    await join(request, "demo", "claude1", "busy");
    assert.equal((await to())[1].to, "claude1");
    for (const more of [{ to: "all" }, { to: "claude1" }, { kind: "task" }, { kind: "plan" }, { wake: false }, { done: true }, { body: " " }]) assert.deepEqual(await guest("board_post", { body: "x", ...more }), { error: "invalid_arguments", failed: true });
    const hidden = await post("claude1", { to: "all" });
    const missing = await guest("board_post", { body: "x", reply_to: 9999 });
    assert.equal(missing.error, "reply_not_found");
    assert.deepEqual(await guest("board_post", { body: "x", reply_to: hidden.id }), missing);
    const { projects: [{ overview }] } = await request("viewer", "/api/overview");
    assert.deepEqual([overview.open, overview.questions, overview.plan, overview.finished], [[], [], null, []]);
  });

  test("a guest that writes a lot is slowed down first and only then refused, also over a restart, and a repeat doesn't count", async t => {
    const dir = await mkdtemp(join_(tmpdir(), "guest-"));
    let stop = [];
    const run = async () => { const it = await localWorker(fn => stop.push(fn), bots, "zone-a", { dir }); Object.assign(it.tokens, bots); return it; };
    t.after(async () => { for (const fn of stop.reverse()) await fn(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
    let request = await run();
    const write = async (body, reply_to) => (await request("guestmkt", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_post", arguments: { project_id: "demo", body, reply_to } } })).result.structuredContent;
    await project(request, "demo");
    await seat(request, "demo", "guestmkt");
    const last = async () => (await request("cos", posts + "?ack=false&since_seq=0")).posts.at(-1);
    const task = await request("cos", posts, { to: "guestmkt", kind: "task", title: "T", body: "x" }, 201);
    const first = await write("text 0");
    for (let i = 0; i < 3; i++) assert.deepEqual(await write("text 0"), first);
    for (let i = 1; i < 14; i++) await write("text " + i);
    // The last loud one, and once more after a lost answer. By now, a new one would be quiet.
    const loud = await write("text 14");
    assert.equal(loud.hint, undefined);
    assert.deepEqual(await write("text 14"), loud);
    assert.equal((await last()).wake, undefined);
    const quiet = await write("text 15", task.id);
    assert.match(quiet.hint, /^The guests of this project have sent a lot in this hour.*Don't send it again\.$/);
    assert.deepEqual(await write("text 15", task.id), quiet);
    assert.deepEqual([(await last()).id, (await last()).wake], [quiet.id, false]);
    assert.equal((await request("cos", posts + "?post_id=" + task.id)).posts[0].status, "answered", "a quiet answer is a report, too");
    for (let i = 16; i < 60; i++) assert.ok((await write("text " + i)).id, String(i));
    assert.ok((await write("text 59")).id, "a repeat goes through, because it stores nothing");
    assert.equal((await write("text 60")).error, "rate_limited");
    for (const fn of stop.reverse()) await fn();
    stop = [];
    request = await run();
    assert.equal((await write("after the restart")).error, "rate_limited");
  });

  test("all guests share the loud posts of an hour, a flood stops only its own guest, and the board's own door has only two calls for them", async t => {
    const { request, guest } = await setup(t, [], {}, { entry: "test/wakes-worker.mjs" });
    const control = async input => (await fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify(input) })).json();
    const now = Date.now(), write = async who => { const { error, hint } = await guest("board_post", { body: randomUUID() }, who); return error ?? (hint ? "quiet" : "loud"); };
    for (const name of ["guestmkt", "guesteng"]) await seat(request, "demo", name);
    await control({ method: "clock", args: [now] });
    for (let i = 0; i < 15; i++) assert.equal(await write(i % 2 ? "guestmkt" : "guesteng"), "loud", String(i));
    for (const name of ["guestmkt", "guesteng"]) assert.equal(await write(name), "quiet");
    for (let i = 0; i < 52; i++) assert.equal(await write("guestmkt"), "quiet", String(i));
    assert.deepEqual([await write("guestmkt"), await write("guesteng")], ["rate_limited", "quiet"]);
    await control({ method: "clock", args: [now + 60 * 60_000 - 1] });
    assert.deepEqual([await write("guestmkt"), await write("guesteng")], ["rate_limited", "quiet"]);
    await control({ method: "clock", args: [now + 60 * 60_000] });
    assert.deepEqual([await write("guestmkt"), await write("guesteng")], ["loud", "loud"]);
    for (const call of ["listAgents", "claim", "finish", "heartbeat"]) assert.deepEqual((await control({ board: "demo", method: "bot", args: ["guestmkt", call, ["guestmkt", {}]] })).data, { error: "forbidden" }, call);
  });

  test("a board that still runs the version before guests shows a guest nothing", async t => {
    const { request, guest, post } = await setup(t, [], {}, { entry: "test/wakes-worker.mjs" });
    const board = async (method, ...args) => (await fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify({ board: "demo", method, args }) })).text();
    await seat(request, "demo", "guestmkt");
    const secret = "secret-" + randomUUID(), hidden = await post("claude1", { to: "codex", title: secret, body: secret });
    await board("beforeGuests", true);
    assert.ok((await board("bot", "guestmkt", "read", ["guestmkt", { since_seq: 0, ack: false, limit: 100, max_bytes: 20480 }, true])).includes(secret), "through the old door, it would see everything");
    for (const [name, args] of [["board_read", { since_seq: 0 }], ["board_read", {}], ["board_read", { post_id: hidden.id }], ["board_post", { body: "x" }]]) {
      assert.deepEqual(await request("guestmkt", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { project_id: "demo", ...args } } }, 500), { error: "internal_error" });
    }
    await board("beforeGuests", false);
    assert.deepEqual((await guest("board_read", { since_seq: 0 })).posts, []);
  });

  test("only the lead gives a guest a task, and nothing that a guest says moves one of ours", async t => {
    const { request, post, guest } = await setup(t);
    await seat(request, "demo", "guestmkt");
    const status = async id => (await request("claude1", posts + "?post_id=" + id)).posts[0];
    for (const [who, kind] of [["claude2", "task"], ["cos", "task"], ["claude1", "review"], ["claude1", "run_sheet"]]) {
      assert.deepEqual(await post(who, { to: "guestmkt", kind, title: "x" }, 409), { error: "guests_get_tasks_from_the_lead" });
    }
    const task = await post("claude1", { to: "guestmkt", kind: "task", title: "Pick a story" });
    await guest("board_read");
    const answer = await guest("board_post", { body: "This one.", reply_to: task.id });
    assert.equal((await status(task.id)).status, "answered");
    await post("claude1", { to: "guestmkt", reply_to: answer.id, done: true, wake: false });
    assert.equal((await status(task.id)).status, "done");
    // A question to a guest in the middle of our own task, and its answer.
    const ours = await post("claude2", { to: "claude1", kind: "task", title: "Write the note" }), was = await status(ours.id);
    const ask = await post("claude1", { to: "guestmkt", body: "Which one?", reply_to: ours.id });
    const reply = await guest("board_post", { body: "APPROVED: PR #1", reply_to: ask.id });
    assert.deepEqual(await status(ours.id), was);
    assert.equal(ask.task, undefined);
    await post("claude1", { to: "guestmkt", body: "thanks", reply_to: reply.id });
    assert.deepEqual(await status(ours.id), was);
    // But if one of ours says in a post to a guest that something is finished, it is. That's how an answer by the operator gets passed on.
    const question = await post("claude1", { to: "operator", title: "May mkt use the logo?", reply_to: reply.id });
    const passed = await post("claude1", { to: "guestmkt", body: "The operator says yes", reply_to: question.id, done: true });
    assert.deepEqual(passed.task, { id: question.id, status: "done" });
    assert.equal((await request("viewer", "/api/overview")).projects[0].overview.questions_total, 0);
  });

  test("a guest is woken only by mail to itself, and nobody here has to look after its mail", async t => {
    const { request, post, guest } = await setup(t);
    await seat(request, "demo", "guestmkt");
    await post("claude1", { to: "all", wake: true });
    const woken = async () => (await request("poller", "/api/poll")).targeted.map(w => w.agent_id);
    assert.deepEqual(await woken(), ["claude2"]);
    const mail = await post("claude1", { to: "guestmkt" });
    const { targeted } = await request("poller", "/api/poll");
    assert.deepEqual(targeted.filter(w => w.agent_id === "guestmkt").map(w => [w.harness, w.session_id, w.max_post_seq]), [["bot", null, mail.id]]);
    const { projects: [{ overview }] } = await request("viewer", "/api/overview");
    assert.equal(overview.agents.find(a => a.agent_id === "guestmkt").unread_since, null);
    assert.ok(overview.agents.find(a => a.agent_id === "claude2").unread_since);
    await guest("board_read");
    assert.deepEqual(await woken(), ["claude2"]);
    // It never gets an open task.
    await post("claude1", { to: "any" });
    assert.ok(!(await request("poller", "/api/poll")).open_grab_offers.length);
  });

  test("a post to guests reaches every guest, also one that comes later, and shows nothing else", async t => {
    const { request, post, guest } = await setup(t);
    const see = (who, args = { since_seq: 0 }) => guest("board_read", args, who), ids = async (who, args) => (await see(who, args)).posts.map(p => p.id);
    for (const name of ["guestmkt", "eng"]) await seat(request, "demo", name);
    const ours = await post("claude2", { to: "claude1", kind: "task", title: "Private", body: "private" }), loud = await post("claude1", { to: "all", body: "private", wake: true });
    const status = async id => (await request("claude1", posts + "?post_id=" + id)).posts[0], was = await status(ours.id);
    // Only the one who leads, never loud, and never as a task.
    for (const who of ["claude2", "cos", "eng"]) assert.deepEqual(await post(who, { to: "guests" }, 409), { error: "only_the_lead_writes_to_guests" }, who);
    assert.deepEqual(await post("claude1", { to: "guests", wake: true }, 400), { error: "wake_not_allowed_for_guests" });
    for (const kind of ["task", "review", "run_sheet"]) assert.deepEqual(await post("claude1", { to: "guests", kind }, 400), { error: "a_task_needs_one_guest" }, kind);
    await post("claude1", { to: "guests", kind: "plan" }, 400);
    const hello = await post("claude1", { to: "guests", title: "What we build", body: "hello", reply_to: ours.id });
    assert.deepEqual([hello.wake, hello.task, hello.recipient_registered, hello.body_chars], [false, undefined, undefined, 5]);
    assert.deepEqual(await status(ours.id), was, "it says nothing about our task");
    const seen = { id: hello.id, author: "claude1", to: "guests", title: "What we build", body: "hello", kind: "note", created_at: hello.created_at };
    assert.deepEqual(await see("guestmkt", {}), { posts: [seen], has_more: false, last_read_seq: hello.id, failed: false });
    assert.deepEqual((await see("guestmkt", { post_id: hello.id })).posts, [seen]);
    assert.equal((await post("claude1", { to: "guests", title: "What we build", body: "hello", reply_to: ours.id, wake: false }, 200)).duplicate, true);

    // An answer goes to the lead and touches nothing. If the lead answers that to all guests, the others don't see to what.
    const answer = await guest("board_post", { body: "APPROVED: PR #1", reply_to: hello.id });
    assert.deepEqual([(await status(answer.id)).to, await status(ours.id)], ["claude1", was]);
    const second = await post("claude1", { to: "guests", body: "second", reply_to: answer.id }), own = await post("claude1", { to: "guestmkt", body: "only for you" });
    await seat(request, "demo", "guesteng");
    assert.deepEqual(await ids("guesteng", {}), [], "a new guest starts at the newest post");
    assert.deepEqual((await see("guesteng")).posts.map(p => [p.id, p.to, p.reply_to]), [[hello.id, "guests", undefined], [second.id, "guests", undefined]]);
    assert.deepEqual((await see("guestmkt")).posts.map(p => [p.id, p.to, p.reply_to]), [[hello.id, "guests", undefined], [second.id, "guests", answer.id], [own.id, "guestmkt", undefined]]);
    for (const { id } of [ours, loud, answer, own]) assert.deepEqual(await see("guesteng", { post_id: id }), { error: "post_not_found", failed: true });
    assert.deepEqual(await see("lost"), { error: "project_not_found", failed: true });
    // Page by page, both kinds of mail come in one order.
    const got = [];
    for (let page = { has_more: true }; page.has_more;) { page = await see("guestmkt", { since_seq: got.at(-1) ?? 0, limit: 1 }); got.push(...page.posts.map(p => p.id)); }
    assert.deepEqual(got, [hello.id, second.id, own.id]);

    // For our own agents, it's somebody else's mail.
    const short = (await request("claude2", posts)).posts.find(p => p.id === hello.id);
    assert.deepEqual([short.to, short.body, short.body_omitted], ["guests", null, true]);
    // That's how an answer by the operator gets passed on to all of them.
    const question = await post("claude1", { to: "operator", title: "May they use the logo?" });
    assert.deepEqual((await post("claude1", { to: "guests", body: "The operator says yes", reply_to: question.id, done: true })).task, { id: question.id, status: "done" });
    const { projects: [{ overview }] } = await request("viewer", "/api/overview");
    assert.deepEqual([overview.open.map(p => p.id), overview.questions_total], [[ours.id], 0]);

    // The name is nobody's, and whoever leads now sends it.
    await seat(request, "demo", "guests", {}, 400);
    await seat(request, "demo", "claude2", { lead: true });
    await post("claude1", { to: "guests" }, 409);
    assert.ok((await post("claude2", { to: "guests", body: "from the new lead" })).id);
    await seat(request, "demo", "guesteng", { remove: true });
    assert.deepEqual(await see("guesteng"), { error: "project_not_found", failed: true });
    await request("admin", path + "/archive", {});
    assert.equal((await ids("guestmkt")).length, 5);
  });

  test("a post to guests wakes each guest once within 15 minutes, together with other quiet mail, and nobody else", async t => {
    const { request, post, guest } = await setup(t, ["claude1", "claude2"], {}, { entry: "test/wakes-worker.mjs" });
    const control = async input => (await fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify(input) })).json();
    const start = Date.now(), minute = 60_000, at = minutes => control({ method: "clock", args: [start + minutes * minute] });
    await at(0);
    for (const name of ["guestmkt", "guesteng", "eng"]) await seat(request, "demo", name);
    // The zone's own answer has to be the same as what the board says right now.
    const woken = async () => {
      const { poll, truth: [truth] } = await control({ method: "both", args: [] }), targets = list => list.map(w => [w.agent_id, w.max_post_seq]);
      assert.deepEqual(targets(poll.targeted), targets(truth.targeted));
      return [targets(poll.targeted), truth.changes_at === null ? null : (truth.changes_at - start) / minute];
    };
    const first = await post("claude1", { to: "guests", body: "one" });
    assert.deepEqual(await woken(), [[], 15]);
    await at(5);
    await post("claude1", { to: "guests", body: "two" });
    await post("claude1", { to: "guestmkt", body: "three", wake: false });
    await at(14.99);
    assert.deepEqual(await woken(), [[], 15]);
    await at(15);
    const both = [["guesteng", first.id], ["guestmkt", first.id]];
    assert.deepEqual(await woken(), [both, null]);
    await at(25);
    assert.deepEqual(await woken(), [both, null], "the next ones make no other wake");
    assert.equal((await guest("board_read", {}, "guestmkt")).posts.length, 3);
    assert.deepEqual(await woken(), [[both[0]], null]);
    await guest("board_read", {}, "guesteng");
    assert.deepEqual(await woken(), [[], null]);
    // Its own quiet mail first, and then the one to all: whatever is older decides.
    const own = await post("claude1", { to: "guestmkt", body: "four", wake: false });
    await at(30);
    const late = await post("claude1", { to: "guests", body: "five" });
    assert.deepEqual(await woken(), [[], 40]);
    await at(40);
    assert.deepEqual(await woken(), [[["guestmkt", own.id]], 45]);
    await at(45);
    assert.deepEqual(await woken(), [[["guesteng", late.id], ["guestmkt", own.id]], null]);
    const loud = await post("claude1", { to: "guesteng", body: "six" });
    assert.deepEqual(await woken(), [[["guesteng", loud.id], ["guestmkt", own.id]], null]);
  });

  test("the zone counts it if a guest asks for a post that isn't its own", async t => {
    const { request, post, guest } = await setup(t);
    await post("claude1", { to: "claude2" });
    for (const name of ["guestmkt", "guesteng", "eng"]) await seat(request, "demo", name);
    await request("eng", posts + "?post_id=99", undefined, 404);
    await guest("board_read", { post_id: 1 });
    await guest("board_post", { body: "x", reply_to: 1 }, "guesteng");
    await request("lost", "/api/overview", undefined, 403);
    for (let i = 0; i < 20 && (await request("viewer", "/api/overview")).refused.length < 3; i++) await sleep(50);
    assert.deepEqual((await request("viewer", "/api/overview")).refused.map(r => [r.agent_id, r.count]), [["guesteng", 1], ["guestmkt", 1], ["lost", 1]]);
  });
});

describe("who leads", { concurrency: 3 }, () => {
  const path = "/api/projects/demo", posts = path + "/posts";
  test("the admin says who leads. That one gets the guests' mail and may close what others have finished", async t => {
    const { request, use } = await start(t);
    await project(request, "demo");
    const lead = async () => (await request("cos", path + "/agents")).lead, post = (who, input, status = 201) => request(who, posts, { body: "x", ...input }, status);
    const set = (agent_id, status) => seat(request, "demo", agent_id, { lead: true }, status);
    assert.equal(await lead(), "cos");
    for (const name of ["claude1", "claude2", "codex"]) await request(name, path + "/agents", { harness: name.replace(/\d/, ""), status: "busy" });
    assert.equal(await lead(), "claude1");
    assert.deepEqual(await set("mkt", 404), { error: "agent_not_registered" });
    for (const name of ["mkt", "guesteng"]) await seat(request, "demo", name);
    for (const who of ["claude1", "cos", "mkt"]) await request(who, path + "/seats", { agent_id: "mkt", lead: true }, 403);
    let n = 0;
    const close = async (who, status) => { const task = await post("claude2", { to: "codex", kind: "task", title: "T" + n++ }); return post(who, { to: "codex", reply_to: task.id, done: true }, status); };
    await close("claude1");
    assert.deepEqual(await close("mkt", 409), { error: "not_your_task" });
    assert.deepEqual(await set("mkt"), { lead: "mkt" });
    assert.equal((await request("viewer", "/api/overview")).projects[0].overview.lead, "mkt", "the page knows it at once");
    for (const more of [{ remove: true }, {}]) await seat(request, "demo", "guesteng", more);
    assert.equal(await lead(), "mkt", "somebody else's seat changes nothing");
    await close("mkt");
    await close("cos");
    assert.deepEqual(await close("claude1", 409), { error: "not_your_task" });
    const sent = await use("guesteng", "board_post", { project_id: "demo", body: "Hello" });
    assert.equal((await request("mkt", posts + "?post_id=" + sent.id)).posts[0].to, "mkt");
    await post("claude1", { to: "guesteng", kind: "task", title: "T" }, 409);
    const given = await post("mkt", { to: "guesteng", kind: "task", title: "T" });
    // Somebody else leads by the time that the guest answers. It still counts as the report.
    await set("codex");
    const report = await use("guesteng", "board_post", { project_id: "demo", body: "Done", reply_to: given.id });
    assert.deepEqual([(await request("cos", posts + "?post_id=" + report.id)).posts[0].to, (await request("cos", posts + "?post_id=" + given.id)).posts[0].status], ["codex", "answered"]);
    await set("mkt");
    assert.equal((await request("viewer", "/api/overview")).projects[0].overview.lead, "mkt");
    // Without its seat, it leads nothing, also not when it comes back.
    await seat(request, "demo", "mkt", { remove: true, force: true });
    assert.equal(await lead(), "claude1");
    await seat(request, "demo", "mkt");
    assert.equal(await lead(), "claude1");
    await set("mkt");
    // A small team can be without claude1, so every seat can lead, and cos also without one.
    assert.deepEqual(await set("codex"), { lead: "codex" });
    assert.deepEqual(await set("cursor", 404), { error: "agent_not_registered" });
    assert.equal(await lead(), "codex");
    assert.deepEqual(await set("cos"), { lead: "cos" });
    assert.deepEqual(await set("claude1"), { lead: "claude1" });
    await close("claude1");
    await request("admin", path + "/archive", {});
    assert.deepEqual(await set("mkt", 409), { error: "project_archived" });
  });

  test("a lead whose seat an older Worker has taken away leads nothing", async t => {
    const { request } = await start(t, {}, { entry: "test/wakes-worker.mjs" });
    await project(request, "demo");
    await seat(request, "demo", "mkt");
    await seat(request, "demo", "mkt", { lead: true });
    await fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify({ board: "demo", method: "exec", args: ["DELETE FROM agents WHERE agent_id = 'mkt'"] }) });
    assert.equal((await request("cos", path + "/agents")).lead, "cos");
    await seat(request, "demo", "mkt");
    assert.equal((await request("cos", path + "/agents")).lead, "cos", "a new seat doesn't bring it back");
    await seat(request, "demo", "mkt", { lead: true });
    await seat(request, "demo", "mkt");
    assert.equal((await request("cos", path + "/agents")).lead, "mkt", "saying again that it has a seat changes nothing");
  });

  test("cos hears a loud post to all only where it has a seat, and everything else everywhere", async t => {
    const { request } = await start(t);
    await project(request, "demo");
    for (const name of ["claude1", "claude2"]) await join(request, "demo", name, "busy");
    const post = input => request("claude1", posts, { body: "x", ...input }, 201);
    const woken = async () => (await request("poller", "/api/poll")).targeted.map(w => w.agent_id).sort(), unread = async () => (await request("viewer", "/api/overview")).projects[0].overview.agents.find(a => a.agent_id === "cos").unread_since;
    // Then the answer says so, and only then.
    const hint = /^cos has no seat here, so this didn't wake it\. If it's a stop.*write to cos, too\.$/;
    assert.match((await post({ to: "all", wake: true })).hint, hint);
    assert.equal((await post({ to: "all", body: "quiet" })).hint, undefined);
    assert.deepEqual([await woken(), await unread()], [["claude2"], null]);
    await request("cos", path + "/agents", { harness: "cos", status: "idle" });
    assert.deepEqual(await woken(), ["claude2", "cos"]);
    assert.ok(await unread());
    assert.equal((await post({ to: "all", body: "again", wake: true })).hint, undefined);
    // Going offline is how it leaves a project again.
    // If a loud post has just come in, the answer says so, because nothing else will.
    const leave = async () => (await request("cos", path + "/agents/heartbeat", { status: "offline" })).hint;
    assert.match(await leave(), /^A loud post to all is still unread.*Read the board now/);
    assert.deepEqual([await woken(), await unread()], [["claude2"], null]);
    await request("cos", posts);
    await request("cos", posts, { to: "all", body: "by cos", wake: true }, 201);
    await post({ to: "all", body: "quiet again" });
    assert.equal(await leave(), undefined);
    await request("claude1", posts);
    assert.match((await post({ to: "all", body: "stop", wake: true })).hint, hint);
    await post({ to: "cos", title: "The owner says stop" });
    assert.deepEqual(await woken(), ["claude2", "cos"]);
    await request("cos", posts);
    await post({ to: "any", title: "Nobody is free" });
    assert.deepEqual((await request("poller", "/api/poll")).escalations.map(w => w.agent_id), ["cos"]);
  });
});
