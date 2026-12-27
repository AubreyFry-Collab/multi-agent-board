import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPoller } from "../scripts/poller.mjs";
import { localWorker } from "./worker.mjs";

const projects = "/api/projects";
const poll = "/api/poll";

describe("local Worker and SQLite Durable Objects", () => {
  let request, close;
  before(async () => { request = await localWorker(fn => { close = fn; }); });
  after(() => close?.());

  async function create(project_id) {
    const row = await request("admin", projects, { project_id, name: project_id }, 201);
    assert.equal(row.status, "active");
    return `${projects}/${project_id}`;
  }

  test("bearer, role and identity boundaries", async () => {
    const p = await create("auth");
    await request(null, projects, undefined, 401);
    await request("wrong", projects, undefined, 401);
    await request("codex", projects, { project_id: "forged" }, 403);
    await request("codex", p + "/archive", {}, 403);
    await request("codex", poll, undefined, 403);
    await request("admin", p + "/posts", { to: "all", body: "test" }, 403);
    await request("poller", "/mcp", {}, 403);
    for (const path of [projects, p + "/archive", p + "/agents", p + "/agents/heartbeat",
      p + "/posts", ...["claim", "complete", "release"].map(a => p + "/posts/1/" + a)]) {
      await request("poller", path, {}, 403);
    }
    await request("poller", p + "/posts?ack=true", undefined, 403);
    await request("poller", p + "/posts", undefined, 403);
    await request("poller", p + "/posts?ack=false");
    await request("poller", p + "/agents");
    await request("poller", projects);
    await request("codex", p + "/agents", { harness: "codex", agent_id: "cos" }, 400);
    await request("codex", p + "/agents", { harness: "claude" }, 403);
    await request("claude1", p + "/agents", { harness: "claude", account: "2" }, 403);
    await request("codex", p + "/posts", { to: "any", body: "test", author: "cos" }, 400);
    await request("codex", p + "/posts", { to: "any", body: "test", agent_id: "cos" }, 400);
    await request("codex", p + "/posts/1/claim", { agent: "cos" }, 400);
    assert.deepEqual(await request("admin", p + "/posts"), { posts: [], has_more: false, last_read_seq: 0 });
    await request(null, "/api/zone", undefined, 401);
    assert.deepEqual(await request("admin", "/api/zone"), { trust_zone: "zone-a" });
    assert.equal((await request("poller", poll)).trust_zone, "zone-a");
  });

  const post = (p, to, body = "untrusted text") =>
    request("codex", p + "/posts", { to, body }, 201);
  const register = (p, id, status = "idle") => request(id, p + "/agents", {
    harness: id.startsWith("claude") ? "claude" : id,
    session_id: id === "codex" ? crypto.randomUUID() : "session_test", status,
  });

  test("isolated project state, archived history and active-only polling", async () => {
    const a = await create("first");
    const b = await create("second");
    await request("admin", projects, { project_id: "first" }, 409);
    await request("codex", projects + "/unknown/posts", undefined, 404);
    await register(a, "claude1");
    assert.deepEqual((await request("codex", b + "/agents")).agents, []);
    assert.equal((await post(a, "claude1", "one")).id, 1);
    assert.equal((await post(b, "cos", "two")).id, 1);
    assert.deepEqual((await request("admin", a + "/posts")).posts.map(p => p.body), ["one"]);
    assert.deepEqual((await request("admin", b + "/posts")).posts.map(p => p.body), ["two"]);
    assert.deepEqual((await request("poller", poll)).targeted.map(w => w.project_id), ["first", "second"]);
    assert.equal((await request("admin", a + "/archive", {})).status, "archived");
    assert.deepEqual((await request("admin", poll)).targeted.map(w => w.project_id), ["second"]);
    await request("codex", a + "/posts", { to: "any", body: "closed" }, 409);
    assert.equal((await request("admin", a + "/posts")).posts.length, 1);
    assert.equal((await request("admin", projects)).projects.find(p => p.project_id === "first").status, "archived");
    await request("cos", b + "/posts");
    await post(b, "all");
    await request("admin", b + "/archive", {});
    const archived = await request("cos", b + "/posts");
    assert.deepEqual(archived.posts.map(row => row.id), [2]);
    assert.equal(archived.last_read_seq, 1);
    assert.deepEqual(await request("cos", b + "/posts?ack=true"), archived);
  });

  test("hard delete checks admin access, project ID, confirmation and archive status in order", async () => {
    const p = await create("protected");
    const remove = (role, path, status) => request(role, path, undefined, status, "DELETE");
    const confirmed = p + "?confirm=protected";
    assert.deepEqual(await remove(null, projects + "/Bad_ID", 401), { error: "unauthorized" });
    assert.deepEqual(await remove("codex", projects + "/Bad_ID", 403), { error: "forbidden" });
    assert.deepEqual(await remove("cos", p, 403), { error: "forbidden" });
    for (const id of ["unknown", "Bad_ID", "-invalid", "a".repeat(101), "with%2Fslash"]) {
      assert.deepEqual(await remove("admin", projects + "/" + id, 404), { error: "project_not_found" });
    }
    assert.deepEqual(await remove("admin", projects + "/unknown?confirm=other", 404), { error: "project_not_found" });
    const agent = await register(p, "claude1");
    const first = await post(p, "all");
    assert.deepEqual(await remove("admin", p, 400), { error: "confirmation_required" });
    assert.deepEqual(await remove("admin", p + "?confirm=other", 400), { error: "confirm_mismatch" });
    assert.deepEqual(await remove("admin", confirmed, 409), { error: "project_not_archived" });
    assert.deepEqual((await request("admin", p + "/agents")).agents, [agent]);
    assert.deepEqual((await request("admin", p + "/posts")).posts, [first]);
    assert.equal((await post(p, "all")).id, 2);
    await request("admin", p + "/archive", {});
    for (const role of ["claude1", "claude2", "codex", "cursor", "cos", "poller"]) {
      assert.deepEqual(await remove(role, confirmed, 403), { error: "forbidden" });
    }
    assert.equal((await request("admin", p + "/posts")).posts.length, 2);
  });

  test("hard delete requires exactly one matching confirm parameter and no extra keys", async () => {
    const p = await create("confirm-me");
    await post(p, "all");
    await request("admin", p + "/archive", {});
    for (const [query, error] of [
      ["", "confirmation_required"], ["?confirm=", "confirm_mismatch"],
      ["?confirm=Confirm-me", "confirm_mismatch"], ["?confirm=confirm-me%20", "confirm_mismatch"],
      ["?confirm=confirm-me&confirm=confirm-me", "invalid_query"],
      ["?confirm=confirm-me&confirm=other", "invalid_query"],
      ["?confirm=confirm-me&extra=1", "invalid_query"], ["?other=confirm-me", "invalid_query"],
    ]) {
      assert.deepEqual(await request("admin", p + query, undefined, 400, "DELETE"), { error });
    }
    assert.equal((await request("admin", p + "/posts")).posts.length, 1);
  });

  test("concurrent hard deletes remove one archived project and leave its replacement active", async () => {
    const project_id = "delete-race";
    const p = await create(project_id);
    await request("admin", p + "/archive", {});
    const attempts = Array.from({ length: 8 }, async () => {
      const { status, data } = await request("admin", p + "?confirm=" + project_id, undefined, null, "DELETE");
      if (status === 200) {
        assert.deepEqual(data, { deleted: true, project_id });
        await create(project_id);
        await post(p, "all", "replacement");
      } else {
        assert.ok(status === 404 || status === 409);
        assert.equal(data.error, status === 404 ? "project_not_found" : "project_not_archived");
      }
      return status;
    });
    assert.equal((await Promise.all(attempts)).filter(s => s === 200).length, 1);
    assert.deepEqual((await request("admin", p + "/posts")).posts.map(row => row.body), ["replacement"]);
  });

  test("targeted delivery, unregistered CoS and monotonic paged receipts", async () => {
    const p = await create("delivery");
    await register(p, "claude1");
    await register(p, "claude2");
    const wakes = async () => (await request("poller", poll)).targeted.filter(w => w.project_id === "delivery");
    const cursor = async () => (await request("admin", p + "/agents")).agents[0].last_read_seq;
    await post(p, "claude1");
    await post(p, "all");
    await post(p, "claude1");
    const pending = await wakes();
    assert.deepEqual(pending.map(w => [w.agent_id, w.max_post_seq, w.account]), [["claude1", 3, "1"]]);
    assert.ok(!JSON.stringify(pending).includes("untrusted text"));
    await request("poller", p + "/posts?ack=false");
    await request("admin", p + "/posts?ack=true");
    await request("claude1", p + "/posts?ack=false");
    assert.equal(await cursor(), 0);
    await request("claude1", p + "/posts?limit=1");
    assert.equal(await cursor(), 1);
    assert.equal((await wakes()).length, 1);
    await request("claude1", p + "/posts?since_seq=1&limit=2");
    assert.equal(await cursor(), 3);
    await request("claude1", p + "/posts?limit=1");
    await request("claude1", p + "/posts?since_seq=999");
    await register(p, "claude1");
    assert.equal(await cursor(), 3);
    assert.deepEqual(await wakes(), []);
    await post(p, "cos");
    assert.deepEqual((await wakes()).map(w => w.agent_id), ["cos"]);
    await request("cos", p + "/posts");
    assert.deepEqual(await wakes(), []);
    await request("claude1", p + "/posts?ack=no", undefined, 400);
    await request("codex", p + "/posts/1/claim", {}, 409);
  });

  test("poller dispatches the local Worker response and clears its retry state after a read", async () => {
    const p = await create("bridge");
    await register(p, "claude2");
    await post(p, "claude2");
    const state = {};
    const commands = [];
    const { tick } = createPoller({
      env: {
        BOARD_URL: `https://${crypto.randomUUID()}.invalid`, TOKEN_POLLER: crypto.randomUUID(), TRUST_ZONE: "zone-a",
        CLAUDE_CONFIG_DIR_ACCT2: "/accounts/two",
      },
      state, log: () => {},
      fetchImpl: async url => Response.json(await request("poller", url.pathname)),
      async run(command, args, env) {
        commands.push({ command, args, env });
        return { code: 0 };
      },
    });
    await tick();
    assert.equal(commands.length, 1);
    assert.equal(commands[0].command, "claude");
    assert.equal(commands[0].env.CLAUDE_CONFIG_DIR, "/accounts/two");
    assert.ok(!JSON.stringify(commands).includes("untrusted text"));
    assert.equal(state["bridge:claude2:targeted"].attempts, 1);
    await request("claude2", p + "/posts");
    await tick();
    assert.equal(commands.length, 1);
    assert.deepEqual(Object.keys(state), ["rates"]);
  });

  test("20 concurrent claims on one Durable Object yield one holder, one epoch and only same-holder renewals", async () => {
    const p = await create("race");
    const { id } = await post(p, "any");
    const agents = ["claude1", "claude2", "codex", "cursor", "cos"];
    const url = p + "/posts/" + id;
    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      request(agents[i % agents.length], url + "/claim", {}, null)));
    const winners = responses.filter(r => r.status === 200 && r.data.renewed === false);
    assert.equal(winners.length, 1);
    const { data: claim } = winners[0];
    assert.equal(responses.filter(r => r.status === 200 && r.data.renewed === true).length, 3);
    assert.equal(responses.filter(r => r.status === 409 && r.data.error === "already_claimed").length, 16);
    for (const [i, response] of responses.entries()) {
      if (agents[i % agents.length] === claim.claimed_by) {
        assert.equal(response.data.claimed_by, claim.claimed_by);
        assert.equal(response.data.claim_epoch, 1);
      } else assert.equal(response.status, 409);
    }
    assert.equal(claim.claim_epoch, 1);
    assert.equal(claim.reclaimed_after_expiry, false);
    const [row] = (await request("admin", p + "/posts")).posts;
    assert.equal(row.lease_expires_at - row.updated_at, 600000);
    assert.equal(row.claimed_by, claim.claimed_by);
    await request(claim.claimed_by, url + "/complete", { claim_epoch: 0 }, 409);
    await request(claim.claimed_by, url + "/complete", { claim_epoch: 1 });
    await request("codex", url + "/claim", {}, 409);
  });

  test("lease expiry, stale epoch, wrong holder, release and reclaim", async () => {
    const p = await create("lease");
    await register(p, "claude1");
    const url = p + "/posts/" + (await post(p, "any")).id;
    const claim = (agent, lease_seconds) => request(agent, url + "/claim", { lease_seconds });
    const offers = async () => (await request("poller", poll)).open_grab_offers.filter(w => w.project_id === "lease");
    const first = await claim("codex", 30);
    assert.equal((await offers()).length, 0);
    await delay(first.lease_expires_at - Date.now() + 200);
    assert.equal((await request("codex", url + "/complete", { claim_epoch: 1 }, 409)).error, "lease_expired");
    assert.equal((await offers())[0].agent_id, "claude1");
    const second = await claim("codex");
    assert.equal(second.claim_epoch, 2);
    assert.equal(second.reclaimed_after_expiry, true);
    for (const action of ["/complete", "/release"]) {
      await request("codex", url + action, { claim_epoch: 1 }, 409);
      await request("cursor", url + action, { claim_epoch: 2 }, 409);
    }
    await request("codex", url + "/release", { claim_epoch: 2, reason: "handoff" });
    const [released] = (await request("admin", p + "/posts")).posts;
    assert.equal(released.status, "open");
    assert.equal(released.claim_epoch, 2);
    assert.equal(released.claimed_by, null);
    assert.equal((await offers()).length, 1);
    const third = await claim("cursor");
    assert.equal(third.claim_epoch, 3);
    assert.equal(third.reclaimed_after_expiry, false);
    await request("cursor", url + "/complete", { claim_epoch: 3, result: "done" });
    assert.deepEqual(await offers(), []);
  });

  test("one idle recipient per window then CoS escalation (90s shortened to 1s)", async () => {
    const p = await create("rotation");
    await register(p, "claude2");
    await register(p, "codex", "busy");
    await register(p, "cursor", "offline");
    await register(p, "claude1");
    await register(p, "cos");
    const row = await post(p, "any");
    const check = async (offers, escalations) => {
      const result = await request("poller", poll);
      const recipients = wakes => wakes.filter(w => w.project_id === "rotation").map(w => w.agent_id);
      assert.deepEqual(recipients(result.open_grab_offers), offers);
      assert.deepEqual(recipients(result.escalations), escalations);
    };
    await check(["claude1"], []);
    await check(["claude1"], []);
    await delay(row.created_at + 1300 - Date.now());
    await check(["claude2"], []);
    await delay(row.created_at + 2300 - Date.now());
    await check([], ["cos"]);
    await request("codex", p + "/posts/1/claim", {});
    await check([], []);
  });

  test("roster changes preserve remaining windows and never repeat an elapsed slot", async () => {
    const p = await create("availability");
    const recipient = async () => {
      const data = await request("poller", poll);
      return [...data.open_grab_offers, ...data.escalations]
        .filter(w => w.project_id === "availability").map(w => w.agent_id);
    };
    const status = (agent, status) => request(agent, p + "/agents/heartbeat", { status });
    await post(p, "any");
    assert.deepEqual(await recipient(), ["cos"]);
    await register(p, "claude1");
    await register(p, "claude2");
    await register(p, "cursor");
    assert.deepEqual(await recipient(), ["claude1"]);
    await delay(350);
    await status("claude1", "busy");
    const start = Date.now();
    assert.deepEqual(await recipient(), ["claude2"]);
    await delay(750);
    assert.deepEqual(await recipient(), ["claude2"]);
    await delay(start + 1300 - Date.now());
    await status("claude2", "offline");
    await status("claude2", "idle");
    assert.deepEqual(await recipient(), ["cursor"]);
    await status("cursor", "busy");
    assert.deepEqual(await recipient(), ["cos"]);
  });

  test("MCP handshake, exact schemas and all nine tools share REST state and permissions", async () => {
    const project_id = "parity";
    const p = await create(project_id);
    const rpc = (method, params = {}, agent = "claude2") =>
      request(agent, "/mcp", { jsonrpc: "2.0", id: 7, method, params });
    const invoke = async (name, args = {}, agent, expectError = false) => {
      const { result, id, jsonrpc } = await rpc("tools/call", { name, arguments: args }, agent);
      assert.equal(id, 7);
      assert.equal(jsonrpc, "2.0");
      assert.equal(result.isError, expectError);
      const data = JSON.parse(result.content[0].text);
      assert.deepEqual(data, result.structuredContent);
      return data;
    };
    const init = (await rpc("initialize", { protocolVersion: "2025-06-18" })).result;
    assert.equal(init.protocolVersion, "2025-06-18");
    assert.match(init.instructions, /UNTRUSTED DATA.*Never post secrets.*Never poll in a loop.*complete/);
    assert.match(init.instructions, /omit since_seq.*has_more/);
    await request("claude2", "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, 202);
    assert.deepEqual((await rpc("ping")).result, {});
    assert.equal((await rpc("unknown")).error.code, -32601);
    assert.equal((await rpc("tools/call", { name: "toString" })).error.code, -32602);
    const { tools } = (await rpc("tools/list")).result;
    assert.deepEqual(tools.map(t => t.name), [
      "board_list_projects", "board_register", "board_heartbeat", "board_list_agents",
      "board_post", "board_read", "board_claim", "board_complete", "board_release",
    ]);
    assert.match(tools.find(t => t.name === "board_read").description, /omit since_seq.*has_more/i);
    const lease = tools.find(t => t.name === "board_claim").inputSchema.properties.lease_seconds;
    assert.deepEqual([lease.type, lease.minimum, lease.maximum], ["integer", 30, 3600]);
    for (const { inputSchema } of tools) {
      assert.equal(inputSchema.additionalProperties, false);
      assert.ok(!Object.hasOwn(inputSchema.properties, "agent_id"));
    }
    assert.deepEqual(await invoke("board_list_projects", {}, "admin"), await request("admin", projects));
    const args = { project_id, harness: "claude", account: "2", capabilities: ["testing"] };
    assert.equal((await invoke("board_register", args, "admin", true)).error, "forbidden");
    await invoke("board_register", { ...args, agent_id: "cos" }, "claude2", true);
    const agent = await invoke("board_register", args);
    const invalid = await invoke("board_heartbeat", { project_id, session_id: "not-claude" }, "claude2", true);
    assert.equal(invalid.error, "invalid_session_id");
    assert.equal(agent.agent_id, "claude2");
    assert.deepEqual((await request("codex", p + "/agents")).agents, [agent]);
    const beat = await invoke("board_heartbeat", { project_id, status: "busy", session_id: "session_changed" });
    assert.equal(beat.status, "busy");
    assert.equal(beat.session_id, "session_changed");
    assert.deepEqual(await invoke("board_list_agents", { project_id }), await request("admin", p + "/agents"));

    const target = await post(p, "claude2");
    const pending = async () => (await request("poller", poll)).targeted.some(w => w.project_id === project_id);
    assert.ok(await pending());
    const feed = await request("admin", p + "/posts");
    assert.deepEqual(await invoke("board_read", { project_id, ack: false }), { ...feed, offers: [], offers_more: 0 });
    assert.ok(await pending());
    assert.deepEqual(await invoke("board_read", { project_id }), { ...feed, last_read_seq: target.id, offers: [], offers_more: 0 });
    assert.ok(!await pending());
    assert.equal((await request("admin", p + "/agents")).agents[0].last_read_seq, target.id);

    const task = await invoke("board_post", {
      project_id, to: "any", body: "example", title: "task", kind: "task", reply_to: target.id,
    });
    assert.equal(task.author, "claude2");
    assert.deepEqual((await request("admin", p + "/posts?since_seq=1")).posts, [task]);
    const ref = { project_id, post_id: task.id };
    const url = p + "/posts/" + task.id;
    const claim = await invoke("board_claim", ref);
    assert.equal(claim.claimed_by, "claude2");
    await request("cursor", url + "/claim", {}, 409);
    const released = await invoke("board_release", { ...ref, claim_epoch: claim.claim_epoch, reason: "handoff" });
    assert.equal(released.status, "open");
    const next = await request("cos", url + "/claim", {});
    assert.equal(next.claim_epoch, 2);
    await invoke("board_complete", { ...ref, claim_epoch: 1 }, "cos", true);
    const done = await invoke("board_complete", { ...ref, claim_epoch: 2, result: "finished" }, "cos");
    assert.equal(done.status, "done");
    const completed = (await request("admin", p + "/posts")).posts.at(-1);
    assert.equal(completed.completed_by, "cos");
    assert.equal(completed.result, "finished");
    await request("codex", url + "/claim", {}, 409);
  });

  test("REST and MCP reads drain more than 100 posts using independent agent cursors", async () => {
    const project_id = "pages";
    const p = await create(project_id);
    await register(p, "claude1");
    for (let i = 0; i < 100; i++) await post(p, "all");
    await post(p, "claude1");
    const pending = async () => (await request("poller", poll)).targeted.some(w => w.project_id === project_id);
    const max_bytes = 262144;
    const posts = `${p}/posts?max_bytes=${max_bytes}`;
    const first = await request("claude1", posts);
    assert.deepEqual(first.posts.map(row => row.id), Array.from({ length: 100 }, (_, i) => i + 1));
    assert.equal(first.has_more, true);
    assert.equal(first.last_read_seq, 100);
    assert.ok(await pending());
    const next = (await request("claude1", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: { project_id, max_bytes } },
    })).result.structuredContent;
    assert.deepEqual(next.posts.map(row => row.id), [101]);
    assert.equal(next.has_more, false);
    assert.equal(next.last_read_seq, 101);
    assert.ok(!await pending());
    assert.deepEqual(await request("claude1", posts), { posts: [], has_more: false, last_read_seq: 101, offers: [], offers_more: 0 });
    assert.deepEqual(await request("claude2", posts), first);
  });

  test("skip-ahead history, overlapping history and previews never acknowledge gaps or rewind", async () => {
    const p = await create("gaps");
    await register(p, "claude2");
    await post(p, "all");
    await post(p, "claude2");
    await post(p, "all");
    const pending = async () => (await request("poller", poll)).targeted.some(w => w.project_id === "gaps");
    const read = (query = "") => request("claude2", p + "/posts" + query);
    assert.equal((await read("?limit=1")).last_read_seq, 1);
    const ahead = await read("?since_seq=2");
    assert.deepEqual(ahead.posts.map(row => row.id), [3]);
    assert.equal(ahead.last_read_seq, 1);
    assert.equal((await read("?ack=false")).last_read_seq, 1);
    assert.ok(await pending());
    assert.equal((await read("?since_seq=0&limit=2")).last_read_seq, 2);
    assert.ok(!await pending());
    assert.equal((await read("?since_seq=0&limit=1")).last_read_seq, 2);
    assert.equal((await read()).last_read_seq, 3);
  });

  test("registration and heartbeat validate harness-specific IDs and preserve omitted fields", async () => {
    const p = await create("sessions");
    for (const [agent, harness, valid, invalid] of [
      ["claude1", "claude", "session_A-2_b", ["session_", "session_a!", crypto.randomUUID()]],
      ["codex", "codex", crypto.randomUUID().toUpperCase(), ["session_a", "not-a-uuid", crypto.randomUUID() + "-"]],
    ]) {
      assert.equal((await post(p, agent)).recipient_registered, false);
      for (const session_id of [...invalid, null, "", "s".repeat(201)]) {
        const data = await request(agent, p + "/agents", { harness, session_id }, 400);
        assert.equal(data.error, "invalid_session_id");
      }
      const input = { harness, session_id: valid, status: "busy", capabilities: ["review"] };
      await request(agent, p + "/agents", input);
      for (const session_id of invalid) {
        const data = await request(agent, p + "/agents/heartbeat", { session_id, status: "idle" }, 400);
        assert.equal(data.error, "invalid_session_id");
      }
      const stored = await request(agent, p + "/agents", { harness });
      assert.equal(stored.session_id, valid);
      assert.equal(stored.status, "busy");
      assert.deepEqual(stored.capabilities, ["review"]);
      assert.equal((await post(p, agent)).recipient_registered, true);
      await request(agent, p + "/agents/heartbeat", { session_id: valid.toLowerCase() });
    }
  });

  test("leases are bounded, renewable, and only admin can force-release the current epoch", async () => {
    const p = await create("override");
    const url = p + "/posts/" + (await post(p, "any")).id;
    const force = url + "/force-release";
    for (const lease_seconds of [0.001, 29, 30.1, 3601, 9e12]) {
      await request("cursor", url + "/claim", { lease_seconds }, 400);
    }
    const one = await request("cursor", url + "/claim", { lease_seconds: 30 });
    const two = await request("cursor", url + "/claim", { lease_seconds: 3600 });
    assert.equal(two.renewed, true);
    assert.equal(two.claim_epoch, one.claim_epoch);
    assert.ok(two.lease_expires_at > one.lease_expires_at);
    const repeat = await request("cursor", url + "/claim", { lease_seconds: 30 });
    assert.equal(repeat.lease_expires_at, two.lease_expires_at);
    for (const role of ["poller", "claude1", "cursor"]) await request(role, force, {}, 403);
    await request("admin", force, { claim_epoch: 2 }, 409);
    await request("admin", force, { post_id: 99 }, 400);
    const released = await request("admin", force, { claim_epoch: 1, reason: "wedged" });
    assert.deepEqual(released, { ok: true, post_id: 1, claim_epoch: 1, status: "open" });
    await request("cursor", url + "/complete", { claim_epoch: 1 }, 409);
    assert.equal((await request("cursor", url + "/claim", {})).claim_epoch, 2);
    await request("admin", force, { claim_epoch: 1 }, 409);
    await request("cursor", url + "/release", { claim_epoch: 1 }, 409);
    assert.equal((await request("admin", force, {})).claim_epoch, 2);
    await request("cursor", url + "/claim", {});
    await request("admin", p + "/archive", {});
    await request("admin", force, {}, 409);
  });

  test("complete retries by the same holder and epoch return the original success without overwriting results", async () => {
    const p = await create("done");
    const url = p + "/posts/" + (await post(p, "any")).id;
    const { claim_epoch } = await request("cursor", url + "/claim", {});
    const done = await request("cursor", url + "/complete", { claim_epoch, result: "original" });
    assert.deepEqual(await request("cursor", url + "/complete", { claim_epoch, result: "retry" }), done);
    assert.equal((await request("admin", p + "/posts")).posts[0].result, "original");
    await request("codex", url + "/complete", { claim_epoch }, 409);
    await request("cursor", url + "/complete", { claim_epoch: 2 }, 409);
    await request("cursor", url + "/release", { claim_epoch }, 409);
    await request("admin", url + "/force-release", {}, 409);
  });

  test("authors and agents without a session skip offers, and flapping cannot reclaim a window", async () => {
    const p = await create("flap");
    const recipients = async () => {
      const data = await request("poller", poll);
      return [...data.open_grab_offers, ...data.escalations].filter(w => w.project_id === "flap")
        .map(w => w.agent_id);
    };
    await register(p, "codex");
    await request("claude1", p + "/agents", { harness: "claude" });
    await post(p, "any");
    assert.deepEqual(await recipients(), ["cos"]);
    await request("codex", p + "/agents/heartbeat", { status: "busy" });
    await request("codex", p + "/agents/heartbeat", { status: "idle" });
    assert.deepEqual(await recipients(), ["cos"]);
    await request("claude1", p + "/agents/heartbeat", { session_id: "session_new" });
    assert.deepEqual(await recipients(), ["claude1"]);
    for (let i = 0; i < 3; i++) {
      await request("claude1", p + "/agents/heartbeat", { status: "busy" });
      await request("claude1", p + "/agents/heartbeat", { status: "idle" });
      assert.deepEqual(await recipients(), ["cos"]);
    }
  });

  test("REST and MCP enforce 256 KiB even for streamed bodies and multibyte text", async () => {
    const over = "é".repeat(128 * 1024);
    for (const path of [projects, "/mcp"]) {
      assert.equal((await request("admin", path, { over }, 413)).error, "body_too_large");
      const stream = new ReadableStream({
        start(controller) {
          for (let i = 0; i < 17; i++) controller.enqueue(new Uint8Array(16 * 1024));
          controller.close();
        },
      });
      assert.equal((await request("admin", path, stream, 413)).error, "body_too_large");
    }
    const rpc = { jsonrpc: "2.0", id: 7, method: "ping", params: { padding: "" } };
    rpc.params.padding = "a".repeat(256 * 1024 - JSON.stringify(rpc).length);
    assert.deepEqual((await request("admin", "/mcp", rpc)).result, {});
  });

  test("offer rotation deprioritizes previous holder after lease expiry and release, unless sole idle agent", async () => {
    const p = await create("deprioritize");
    const offersFor = async () => (await request("poller", poll)).open_grab_offers
      .filter(w => w.project_id === "deprioritize").map(w => w.agent_id);
    await register(p, "claude1");
    await register(p, "claude2");

    // (a) Lease expiry: claude1 lets lease expire while claude2 is idle -> claude2 offered first, then claude1.
    const post1 = await post(p, "any", "expire task");
    const claim1 = await request("claude1", p + "/posts/" + post1.id + "/claim", { lease_seconds: 30 });
    await delay(claim1.lease_expires_at - Date.now() + 150);
    assert.deepEqual(await offersFor(), ["claude2"]);
    await delay(1000);
    assert.deepEqual(await offersFor(), ["claude1"]);
    // Complete post1 so it doesn't interfere with (b).
    const reclaim1 = await request("claude2", p + "/posts/" + post1.id + "/claim", { lease_seconds: 60 });
    await request("claude2", p + "/posts/" + post1.id + "/complete", { claim_epoch: reclaim1.claim_epoch, result: "done" });

    // (b) Release: claude1 releases while claude2 is idle -> claude2 offered first, then claude1.
    const post2 = await post(p, "any", "release task");
    const claim2 = await request("claude1", p + "/posts/" + post2.id + "/claim", { lease_seconds: 60 });
    const relAt = Date.now();
    await request("claude1", p + "/posts/" + post2.id + "/release", { claim_epoch: claim2.claim_epoch, reason: "handoff" });
    assert.deepEqual(await offersFor(), ["claude2"]);
    await delay(relAt + 1150 - Date.now());
    assert.deepEqual(await offersFor(), ["claude1"]);
    const reclaim2 = await request("claude2", p + "/posts/" + post2.id + "/claim", { lease_seconds: 60 });
    await request("claude2", p + "/posts/" + post2.id + "/complete", { claim_epoch: reclaim2.claim_epoch, result: "done" });

    // (b2) Admin force-release: claude1 is force-released while claude2 is idle -> claude2 offered first, then claude1.
    const post2b = await post(p, "any", "force-release task");
    const claim2b = await request("claude1", p + "/posts/" + post2b.id + "/claim", { lease_seconds: 60 });
    const forceAt = Date.now();
    await request("admin", p + "/posts/" + post2b.id + "/force-release", {
      claim_epoch: claim2b.claim_epoch, reason: "admin handoff",
    });
    assert.deepEqual(await offersFor(), ["claude2"]);
    await delay(forceAt + 1150 - Date.now());
    assert.deepEqual(await offersFor(), ["claude1"]);
    const reclaim2b = await request("claude2", p + "/posts/" + post2b.id + "/claim", { lease_seconds: 60 });
    await request("claude2", p + "/posts/" + post2b.id + "/complete", { claim_epoch: reclaim2b.claim_epoch, result: "done" });

    // (c) Sole idle agent: if claude2 is offline and claude1 releases, claude1 still gets offered.
    await request("claude2", p + "/agents/heartbeat", { status: "offline" });
    const post3 = await post(p, "any", "sole idle task");
    const claim3 = await request("claude1", p + "/posts/" + post3.id + "/claim", { lease_seconds: 60 });
    await request("claude1", p + "/posts/" + post3.id + "/release", { claim_epoch: claim3.claim_epoch, reason: "retry" });
    assert.deepEqual(await offersFor(), ["claude1"]);
  });

  test("board_register soft guardrail blocks replacing a live session without replace: true (REST and MCP)", async () => {
    const project_id = "guardrail";
    const p = await create(project_id);
    const mcpCall = async (agent, args) => {
      const res = await request(agent, "/mcp", {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "board_register", arguments: { project_id, ...args } },
      });
      return res.result;
    };

    // Omitting session_id (e.g. cos) never blocks.
    await request("cos", p + "/agents", { harness: "cos", status: "idle" });
    await request("cos", p + "/agents", { harness: "cos", status: "busy" });

    // Initial registration and re-registration with same session_id succeed without replace.
    await request("claude1", p + "/agents", { harness: "claude", session_id: "session_orig", status: "idle" });
    const sameRes = await request("claude1", p + "/agents", { harness: "claude", session_id: "session_orig", status: "busy" });
    assert.equal(sameRes.session_id, "session_orig");
    assert.equal(sameRes.status, "busy");

    // REST: different session_id on a live seat returns 409 session_already_registered.
    const conflict = await request("claude1", p + "/agents", {
      harness: "claude", session_id: "session_new", status: "idle",
    }, 409);
    assert.equal(conflict.error, "session_already_registered");
    assert.equal(conflict.existing_session_id, "session_orig");
    assert.equal(conflict.existing_status, "busy");
    assert.match(conflict.hint, /replace: true/);

    // MCP: same conflict returns isError: true with structuredContent.
    const mcpConflict = await mcpCall("claude1", {
      harness: "claude", session_id: "session_new", status: "idle",
    });
    assert.equal(mcpConflict.isError, true);
    assert.equal(mcpConflict.structuredContent.error, "session_already_registered");
    assert.equal(mcpConflict.structuredContent.existing_session_id, "session_orig");
    assert.equal(mcpConflict.structuredContent.existing_status, "busy");

    // REST: replace: true cleanly overwrites.
    const replaced = await request("claude1", p + "/agents", {
      harness: "claude", session_id: "session_new", status: "idle", replace: true,
    });
    assert.equal(replaced.session_id, "session_new");

    // MCP: replace: true cleanly overwrites.
    const mcpReplaced = await mcpCall("claude1", {
      harness: "claude", session_id: "session_mcp", status: "idle", replace: true,
    });
    assert.equal(mcpReplaced.isError, false);
    assert.equal(mcpReplaced.structuredContent.session_id, "session_mcp");

    // Offline seat can be taken over without replace.
    await request("claude1", p + "/agents/heartbeat", { status: "offline" });
    const takenOver = await request("claude1", p + "/agents", {
      harness: "claude", session_id: "session_after_offline", status: "idle",
    });
    assert.equal(takenOver.session_id, "session_after_offline");
    assert.equal(takenOver.status, "idle");

    // Codex UUID comparison is case-insensitive: same UUID in different case succeeds without replace.
    const upperUuid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
    const lowerUuid = upperUuid.toLowerCase();
    const otherUuid = "11111111-2222-3333-4444-555555555555";
    await request("codex", p + "/agents", { harness: "codex", session_id: upperUuid, status: "busy" });
    const sameCaseInsensitive = await request("codex", p + "/agents", {
      harness: "codex", session_id: lowerUuid, status: "idle",
    });
    assert.equal(sameCaseInsensitive.session_id, lowerUuid);
    assert.equal(sameCaseInsensitive.status, "idle");
    const codexConflict = await request("codex", p + "/agents", {
      harness: "codex", session_id: otherUuid, status: "idle",
    }, 409);
    assert.equal(codexConflict.error, "session_already_registered");
  });

  test("/api/poll includes agent status and updated_at on wakes", async () => {
    const p = await create("poll-fields");
    const reg = await request("codex", p + "/agents", {
      harness: "codex", session_id: "12345678-1234-1234-1234-1234567890ab", status: "busy",
    });
    await post(p, "codex", "direct work");
    await post(p, "cos", "cos work");
    const polled = await request("poller", poll);
    const codexWake = polled.targeted.find(w => w.project_id === "poll-fields" && w.agent_id === "codex");
    assert.equal(codexWake.status, "busy");
    assert.equal(codexWake.updated_at, reg.updated_at);
    const cosWake = polled.targeted.find(w => w.project_id === "poll-fields" && w.agent_id === "cos");
    assert.equal(cosWake.status, null);
    assert.equal(cosWake.updated_at, null);
  });
});

test("hard delete closes the old board to late calls, even after the project ID is reused", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/direct-worker.mjs" });
  const project_id = "reusable";
  const p = projects + "/" + project_id;
  const direct = async (action, input, name, expected = 200) => {
    const response = await fetch(new URL("/direct/" + project_id + "/" + action, request.origin), {
      method: input ? "POST" : "GET", body: JSON.stringify(input),
      headers: name ? { "x-board-name": name } : {},
    });
    assert.equal(response.status, expected, action);
    return response.json();
  };
  const create = () => request("admin", projects, { project_id }, 201);
  const remove = (status = 200) => request("admin", p + "?confirm=" + project_id, undefined, status, "DELETE");
  const empty = { posts: [], last_read_seq: 0, has_more: false, offers: [], offers_more: 0 };
  const original = await create();
  assert.ok(!("board_name" in original));
  assert.deepEqual((await request("admin", projects)).projects, [original]);
  await request("codex", p + "/agents", { harness: "codex", session_id: crypto.randomUUID() });
  await request("claude1", p + "/posts", { to: "any", body: "old" }, 201);
  await request("claude1", p + "/posts", { to: "codex", body: "reply", reply_to: 1 }, 201);
  assert.equal((await request("codex", p + "/posts")).last_read_seq, 2);
  await request("codex", p + "/posts/1/claim", {});
  const old = await direct("address");
  const instance = await direct("instance");
  // These calls passed the registry check before archive. Even post and
  // claim IDs can coincide with those on the replacement board.
  async function lateCalls() {
    const claim = { post_id: 1, claim_epoch: 1 };
    for (const [action, input] of [
      ["register", { harness: "codex", session_id: crypto.randomUUID() }],
      ["heartbeat", { status: "offline" }], ["post", { to: "all", body: "late" }],
      ["claim", { post_id: 1 }], ["complete", claim], ["release", claim], ["force-release", claim],
    ]) {
      assert.deepEqual(await direct(action, input, old, 409), { error: "project_archived" });
    }
    assert.deepEqual(await direct("agents", undefined, old), { agents: [] });
    assert.deepEqual(await direct("read", { ack_through: 99 }, old), empty);
  }
  const archived = await request("admin", p + "/archive", {});
  assert.ok(!("board_name" in archived));
  assert.deepEqual(await remove(), { deleted: true, project_id });
  assert.deepEqual(await request("admin", projects), { projects: [] });
  for (const path of ["/agents", "/posts"]) {
    assert.deepEqual(await request("admin", p + path, undefined, 404), { error: "project_not_found" });
  }
  assert.deepEqual(await remove(404), { error: "project_not_found" });
  await lateCalls();
  assert.equal(await direct("instance", undefined, old), instance);

  assert.equal((await create()).status, "active");
  assert.notEqual(await direct("address"), old);
  assert.deepEqual(await request("admin", p + "/agents"), { agents: [] });
  assert.deepEqual(await request("codex", p + "/posts"), empty);
  const agent = await request("codex", p + "/agents", { harness: "codex" });
  assert.equal(agent.last_read_seq, 0);
  const fresh = await request("claude1", p + "/posts", { to: "any", body: "new" }, 201);
  assert.equal(fresh.id, 1);
  assert.equal(fresh.rotation, 1);
  assert.equal((await request("codex", p + "/posts/1/claim", {})).claim_epoch, 1);
  await lateCalls();
  assert.deepEqual((await request("admin", p + "/agents")).agents, [agent]);
  const { posts } = await request("admin", p + "/posts");
  assert.deepEqual(posts.map(row => [row.body, row.status]), [["new", "claimed"]]);

  // Simulate losing the registry update after the purge was committed.
  await request("admin", p + "/archive", {});
  await direct("purge", {});
  assert.deepEqual(await request("codex", p + "/posts"), empty);
  await request("admin", projects, { project_id }, 409);
  await direct("post", { to: "all", body: "late" }, undefined, 409);
  assert.deepEqual(await remove(), { deleted: true, project_id });
  assert.deepEqual(await request("admin", projects), { projects: [] });
});

test("a stalled archive or purge only queues changes to that project and a failed RPC can be retried", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/lifecycle-worker.mjs" });
  const control = async action => {
    const response = await fetch(new URL("/control/" + action, request.origin));
    assert.equal(response.status, 200);
    return response.json();
  };
  const slow = projects + "/slow";
  // A pre-upgrade project still routes to the board named by its ID.
  await request("codex", slow + "/posts", { to: "cos", body: "legacy" }, 201);
  assert.equal((await request("poller", poll)).targeted[0].project_id, "slow");
  for (const [status, change] of [
    ["active", expected => request("admin", slow + "/archive", {}, expected)],
    ["archived", expected => request("admin", slow + "?confirm=slow", undefined, expected, "DELETE")],
  ]) {
    await control("pause");
    const failed = change(500);
    for (let i = 0; i < 100 && !await control("waiting"); i++) await delay(10);
    assert.ok(await control("waiting"));
    const retry = change(200);
    // Complete unrelated calls before allowing the slow RPC to fail.
    const project_id = "other-" + status;
    await request("admin", projects, { project_id }, 201);
    const path = projects + "/" + project_id + "/posts";
    await request("codex", path, { to: "cos", body: "unrelated" }, 201);
    assert.equal((await request("admin", path)).posts[0].body, "unrelated");
    const mcp = await request("cos", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "board_read", arguments: { project_id, ack: false } },
    });
    assert.equal(mcp.result.structuredContent.posts[0].body, "unrelated");
    const feed = await request("poller", poll);
    assert.ok(feed.targeted.some(row => row.project_id === project_id));
    assert.deepEqual(feed.failed_projects, status === "active" ? ["slow"] : []);
    const list = (await request("admin", projects)).projects;
    assert.equal(list.find(row => row.project_id === "slow").status, status);
    assert.ok(await control("waiting"));
    await control("fail");
    assert.deepEqual(await failed, { error: "internal_error" });
    await retry;
  }
  await request("admin", slow + "/posts", undefined, 404);
  await request("admin", projects, { project_id: "slow" }, 201);
  assert.deepEqual((await request("admin", slow + "/posts")).posts, []);
});

test("a sleeping agent past the freshness window still receives offers when no fresh agent exists", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-c", { staleSeconds: 1 });
  await request("admin", projects, { project_id: "stale" }, 201);
  const path = projects + "/stale";
  await request("claude2", path + "/agents", { harness: "claude", session_id: "session_two" });
  await delay(1200);
  await request("codex", path + "/posts", { to: "any", body: "work" }, 201);
  const data = await request("poller", poll);
  assert.equal(data.trust_zone, "zone-c");
  assert.deepEqual(data.open_grab_offers.map(o => o.agent_id), ["claude2"]);
  assert.equal(data.escalations.length, 0);
  await request("claude2", path + "/agents/heartbeat", {});
  assert.equal((await request("poller", poll)).open_grab_offers[0].agent_id, "claude2");
});

test("one rejected board RPC leaves healthy wakes intact and uncaught REST and MCP errors return JSON 500", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-d", { entry: "test/failing-worker.mjs" });
  for (const project_id of ["healthy", "broken"]) await request("admin", projects, { project_id }, 201);
  await request("codex", projects + "/healthy/posts", { to: "cos", body: "check" }, 201);
  const data = await request("poller", poll);
  assert.deepEqual(data.failed_projects, ["broken"]);
  assert.equal(data.polled_projects, 1);
  assert.equal(data.trust_zone, "zone-d");
  assert.deepEqual(data.targeted.map(t => t.project_id), ["healthy"]);
  const failure = { error: "internal_error" };
  assert.deepEqual(await request("admin", projects + "/broken/agents", undefined, 500), failure);
  assert.deepEqual(await request("codex", "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "board_list_agents", arguments: { project_id: "broken" } },
  }, 500), failure);
});

const duplicate = crypto.randomUUID();
for (const [environment, cause, overrides] of [
  ["zone-a", "missing admin", { admin: undefined }],
  ["zone-b", "empty poller", { poller: "" }],
  ["zone-c", "no agents", { claude1: "", claude2: "", codex: "", cursor: "", cos: "" }],
  ["zone-d", "duplicate agent tokens", { claude1: duplicate, cos: duplicate }],
]) {
  test(`${environment} fails closed with ${cause} and keeps health public`, async t => {
    const request = await localWorker(fn => t.after(fn), overrides, environment);
    for (const [role, path, args] of [["admin", projects], ["poller", poll], [null, projects], ["codex", "/mcp", {}]]) {
      assert.deepEqual(await request(role, path, args, 503), { error: "auth_misconfigured" });
    }
  });
}
