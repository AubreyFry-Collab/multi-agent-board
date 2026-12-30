import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, before, after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { localWorker } from "./worker.mjs";

const projects = "/api/projects";
const hint = /posts start at 1 again.*without since_seq/;

// The Worker remembers where a board is. That must never lead a call to the wrong board, and never to an empty
// answer that only looks like "nothing new".
describe("the remembered address of a board", { concurrency: 1 }, () => {
  const cleanup = [];
  let request, count = 0;
  before(async () => { request = await localWorker(fn => cleanup.push(fn), {}, "zone-a", { entry: "test/address-worker.mjs" }); });
  after(async () => { for (const fn of cleanup.reverse()) await fn(); });

  const control = async (action, query = {}) => {
    const response = await fetch(new URL(`/control/${action}?${new URLSearchParams(query)}`, request.origin));
    assert.equal(response.status, 200, action);
    return response.json();
  };
  const lookups = () => control("lookups");
  const address = project => control("address", { project });
  const register = path => request("codex", path + "/agents", { harness: "codex", session_id: randomUUID() });
  const post = (path, input = {}, status = 201) => request("claude1", path + "/posts", { to: "codex", body: "x" + randomUUID(), ...input }, status);
  const remove = async (project_id, path) => {
    await request("admin", path + "/archive", {});
    await request("admin", `${path}?confirm=${project_id}`, undefined, 200, "DELETE");
  };
  // A project with an agent, a post for it and an open task that it has claimed.
  async function start(project_id, replaces = false) {
    const path = projects + "/" + project_id;
    await request("admin", projects, { project_id }, 201);
    // The first call that still has the old address finds out.
    if (replaces) assert.equal((await request("admin", path + "/agents", undefined, 409)).error, "project_replaced");
    await register(path);
    await post(path, { title: "for codex" });
    await post(path, { to: "any", title: "open" });
    const { claim_epoch } = await request("codex", path + "/posts/2/claim", {});
    return { path, claim_epoch, board: await address(project_id) };
  }
  const create = async () => { const project_id = "p" + ++count; return { project_id, ...await start(project_id) }; };
  // Reads without confirming, so that the Worker remembers this board and nothing else changes.
  const remember = async path => {
    await request("codex", path + "/posts?ack=false");
    await lookups();
    await request("codex", path + "/posts?ack=false");
    assert.equal(await lookups(), 0, "remembered");
  };
  const fiveMinutes = 5 * 60_000;
  const later = ms => control("wait", { ms });
  const waiting = async board => {
    for (let i = 0; i < 500; i++) {
      if (await control("waiting", { board })) return;
      await delay(5);
    }
    assert.fail("the call never reached the board");
  };
  const cursor = async path => (await request("admin", path + "/agents")).agents.find(a => a.agent_id === "codex").last_read_seq;
  const task = async path => (await request("admin", path + "/posts?post_id=2")).posts[0];

  test("one lookup is enough for everything that agents do in five minutes, over REST and MCP", async () => {
    const { path, project_id, claim_epoch } = await create();
    // A write is enough to remember the board, too.
    await later(fiveMinutes);
    await lookups();
    await request("codex", path + "/agents/heartbeat", { status: "busy" });
    await request("codex", path + "/posts");
    await request("codex", path + "/posts", { to: "claude1", body: "answer", reply_to: 1 }, 201);
    await request("codex", path + "/posts/2/complete", { claim_epoch });
    await request("claude1", path + "/posts?post_ids=1,2");
    await request("admin", path + "/agents");
    await later(fiveMinutes - 30_000);
    const mcp = await request("claude1", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: { project_id, post_id: 1 } },
    });
    assert.deepEqual(Object.keys(mcp.result.structuredContent), ["posts"], "the sign stays inside the Worker");
    assert.equal(await lookups(), 1);
    await later(30_000);
    await request("codex", path + "/posts");
    assert.equal(await lookups(), 1, "five minutes after the lookup, however often it was used");
  });

  test("an unknown project is never remembered", async () => {
    const project_id = "p" + ++count, path = projects + "/" + project_id;
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await request("codex", path + "/posts", undefined, 404), { error: "project_not_found" });
    }
    await request("admin", projects, { project_id }, 201);
    await post(path);
    assert.equal((await request("codex", path + "/posts")).posts.length, 1);
  });

  test("an archived project answers like one that was never remembered", async () => {
    const { path, claim_epoch } = await create();
    await remember(path);
    await request("admin", path + "/archive", {});
    // The first call finds out, and the second one no longer has the address.
    for (let i = 0; i < 2; i++) {
      const read = await request("codex", path + "/posts?ack_through=2");
      assert.deepEqual([read.posts.map(p => p.id), read.last_read_seq], [[1, 2], 0]);
    }
    assert.equal(await cursor(path), 0, "nothing is confirmed");
    for (const [at, input] of [["/posts", { to: "all", body: "late" }], ["/agents/heartbeat", {}], ["/posts/2/complete", { claim_epoch }]]) {
      assert.deepEqual(await request("codex", path + at, input, 409), { error: "project_archived" });
    }
    await lookups();
    await request("codex", path + "/posts");
    await request("codex", path + "/posts");
    assert.equal(await lookups(), 4, "an archived board is never remembered, and each call checks if it's still there");
  });

  const calls = {
    "a read": path => ["codex", path + "/posts"],
    "a preview": path => ["codex", path + "/posts?ack=false"],
    "a read from an old number": path => ["codex", path + "/posts?since_seq=2"],
    "a confirmation": path => ["codex", path + "/posts?ack=false&ack_through=1"],
    "one post": path => ["codex", path + "/posts?post_id=1"],
    "several posts": path => ["codex", path + "/posts?post_ids=1,2"],
    "the agents": path => ["codex", path + "/agents"],
    "a registration": path => ["codex", path + "/agents", { harness: "codex", session_id: randomUUID(), replace: true }],
    "a heartbeat": path => ["codex", path + "/agents/heartbeat", { status: "busy" }],
    "a post": path => ["codex", path + "/posts", { to: "claude1", body: "late" }],
    "a claim": path => ["codex", path + "/posts/2/claim", {}],
    "a completion": (path, claim_epoch) => ["codex", path + "/posts/2/complete", { claim_epoch }],
    "a release": (path, claim_epoch) => ["codex", path + "/posts/2/release", { claim_epoch }],
  };

  test("a deleted project is gone for every call, not empty", async () => {
    for (const [name, call] of Object.entries(calls)) {
      const { project_id, path, claim_epoch } = await create();
      await remember(path);
      await remove(project_id, path);
      const [role, at, input] = call(path, claim_epoch);
      for (let i = 0; i < 2; i++) assert.deepEqual(await request(role, at, input, 404), { error: "project_not_found" }, name);
    }
  });

  // In both projects, the post, the task and the claim have the same numbers. The call is on its way to the old
  // board, with everything it needs, when the project is replaced.
  for (const known of [true, false]) {
    test(`a new project with the same ID is left alone by a late call, with ${known ? "a remembered" : "a fresh"} address`, async () => {
      for (const [name, call] of Object.entries(calls)) {
        const { project_id, path, claim_epoch, board } = await create();
        if (known) await remember(path);
        else await later(fiveMinutes);
        const [role, at, input] = call(path, claim_epoch);
        await control("hold", { board });
        const late = request(role, at, input, null);
        await waiting(board);
        await remove(project_id, path);
        const renewed = await start(project_id, known);
        assert.equal(renewed.claim_epoch, claim_epoch);
        await control("release", { board });
        const { status, data } = await late;
        assert.deepEqual([status, data.error], [409, "project_replaced"], name);
        assert.match(data.hint, hint);
        const { status: open, claimed_by, result } = await task(path);
        assert.deepEqual([open, claimed_by, result, await cursor(path)], ["claimed", "codex", null, 0], name);
        const agents = (await request("admin", path + "/agents")).agents;
        assert.deepEqual(agents.map(a => [a.agent_id, a.status]), [["codex", "idle"]], name);
        assert.deepEqual((await request("codex", path + "/posts")).posts.map(p => p.title), ["for codex", "open"], name);
      }
    });
  }

  test("a late call to a project that was only deleted finds nothing, not an empty board", async () => {
    for (const [name, call] of Object.entries(calls)) {
      const { project_id, path, claim_epoch, board } = await create();
      await later(fiveMinutes);
      const [role, at, input] = call(path, claim_epoch);
      await control("hold", { board });
      const late = request(role, at, input, null);
      await waiting(board);
      await remove(project_id, path);
      await control("release", { board });
      assert.deepEqual(await late, { status: 404, data: { error: "project_not_found" } }, name);
    }
  });

  test("a late answer doesn't bring the old address back", async () => {
    const { project_id, path, board } = await create();
    await later(fiveMinutes);
    await control("holdAnswer", { board });
    const late = request("codex", path + "/posts", undefined, null);
    await waiting(board);
    await remove(project_id, path);
    await start(project_id);
    await remember(path);
    await control("release", { board });
    assert.deepEqual((await late).data.posts.map(p => p.id), [1, 2], "that read was still right");
    await post(path);
    assert.equal(await lookups(), 0);
  });

  test("while a project is being deleted, a read finds nothing, not an empty board", async () => {
    const { project_id, path, board } = await create();
    await request("admin", path + "/archive", {});
    await control("holdAnswer", { board });
    const deleted = request("admin", `${path}?confirm=${project_id}`, undefined, 200, "DELETE");
    await waiting(board);
    for (const at of ["/posts", "/posts?ack=false", "/posts?post_id=1", "/posts?post_ids=1,2", "/agents"]) {
      assert.deepEqual(await request("codex", path + at, undefined, 404), { error: "project_not_found" }, at);
    }
    assert.deepEqual(await request("codex", path + "/posts", { to: "all", body: "late" }, 409), { error: "project_archived" });
    await control("release", { board });
    await deleted;
    await request("codex", path + "/posts", undefined, 404);
  });

  test("the first answer of all doesn't bring an old address back, whether a newer lookup is finished or not", async () => {
    const read = path => request("codex", path + "/posts?ack=false", undefined, null);
    const held = async (path, board) => {
      await control("holdAnswer", { board });
      const answer = read(path);
      await waiting(board);
      return async () => {
        await control("release", { board });
        assert.equal((await answer).status, 200, "that read was still right");
      };
    };
    for (const finished of [true, false]) {
      const project_id = "p" + ++count, path = projects + "/" + project_id;
      await request("admin", projects, { project_id }, 201);
      const old = await held(path, await address(project_id));
      await remove(project_id, path);
      if (finished) assert.equal((await read(path)).status, 404);
      await request("admin", projects, { project_id }, 201);
      const newer = finished ? undefined : await held(path, await address(project_id));
      await old();
      await newer?.();
      assert.equal((await read(path)).status, 200, finished ? "finished" : "on its way");
    }
  });

  test("a call that comes after the replacement is stopped once, and the next one reaches the new project", async () => {
    const { project_id, path } = await create();
    await remember(path);
    await remove(project_id, path);
    await request("admin", projects, { project_id }, 201);
    assert.equal((await post(path, {}, 409)).error, "project_replaced");
    await post(path, { title: "again" });
    assert.deepEqual((await request("codex", path + "/posts")).posts.map(p => p.title), ["again"]);
    // The same if the new project is already archived, too.
    await remove(project_id, path);
    await request("admin", projects, { project_id }, 201);
    await request("admin", path + "/archive", {});
    assert.equal((await request("codex", path + "/posts", undefined, 409)).error, "project_replaced");
    assert.deepEqual((await request("codex", path + "/posts")).posts, []);
  });

  test("a call that fails is an error and is never repeated", async () => {
    const { path, board, claim_epoch } = await create();
    for (const known of [true, false]) {
      for (const [at, input] of [["/posts", undefined], ["/posts", { to: "claude1", body: "once" }], ["/posts/2/complete", { claim_epoch }]]) {
        if (known) await remember(path);
        else await later(fiveMinutes);
        await control("calls", { board });
        await control("break", { board });
        assert.deepEqual(await request("codex", path + at, input, 500), { error: "internal_error" });
        assert.equal(await control("calls", { board }), 1);
      }
    }
    assert.deepEqual((await request("codex", path + "/posts")).posts.map(p => p.id), [1, 2]);
    assert.equal((await task(path)).status, "claimed");
  });

  test("during an update, a board that doesn't say if it's active is asked once, and the registry afterwards", async () => {
    const reads = ["/posts", "/posts?post_id=1", "/posts?post_ids=1,2", "/agents"];
    const { path, board } = await create();
    await remember(path);
    await control("age", { board });
    await control("calls", { board });
    // This read confirms its posts. A second one would find nothing, and the agent would never see them.
    const read = await request("codex", path + "/posts");
    assert.deepEqual([read.posts.map(p => p.id), read.last_read_seq], [[1, 2], 2]);
    assert.deepEqual([await control("calls", { board }), await lookups()], [1, 1]);
    for (const at of reads) {
      await request("codex", path + at);
      assert.deepEqual([await control("calls", { board }), await lookups()], [1, 2], at);
    }
    // Deleted, this board would look like a project with nothing in it.
    for (const replaced of [false, true]) {
      for (const at of reads) {
        const { project_id, path, board } = await create();
        await remember(path);
        await control("age", { board });
        await remove(project_id, path);
        if (replaced) await request("admin", projects, { project_id }, 201);
        const { status, data } = await request("codex", path + at, undefined, null);
        assert.deepEqual([status, data.error], replaced ? [409, "project_replaced"] : [404, "project_not_found"], at);
      }
    }
  });
});
