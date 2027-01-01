import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createPoller, MAX_ATTEMPTS } from "../scripts/poller.mjs";
import { localWorker } from "./worker.mjs";

// The switch on a post that says if it wakes, posts sent twice, and opening several posts.
const projects = "/api/projects";
const seats = ["claude1", "claude2", "codex", "cos", "cursor"];
const MINUTE = 60_000;
const ids = rows => rows.map(row => row.id);

describe("the wake switch, repeated posts and opening several posts", () => {
  let request, close, count = 0;
  before(async () => {
    request = await localWorker(fn => { close = fn; }, {}, "zone-a", { entry: "test/metered-worker.mjs", windowSeconds: 3600 });
  });
  after(() => close?.());

  // Every agent is registered, also cos: without a seat, a loud post to all doesn't wake it.
  async function create() {
    const id = "p" + ++count;
    const p = `${projects}/${id}`;
    await request("admin", projects, { project_id: id }, 201);
    for (const seat of seats) {
      await request(seat, p + "/agents", {
        harness: seat.startsWith("claude") ? "claude" : seat, status: "idle",
        session_id: seat === "codex" ? crypto.randomUUID() : "session_test",
      });
    }
    const metered = (op, input) => fetch(new URL("/metered/" + op, request.origin), { method: "POST", body: JSON.stringify(input) });
    const feed = async kind => (await request("poller", "/api/poll"))[kind].filter(w => w.project_id === id);
    return {
      id, p,
      send: (from, to, extra = {}, status = 201) =>
        request(from, p + "/posts", { to, body: "text " + ++count, ...extra }, status),
      woken: async () => (await feed("targeted")).map(w => w.agent_id),
      offers: () => feed("open_grab_offers"),
      read: (role, query = "", status = 200) => request(role, `${p}/posts${query}`, undefined, status),
      async tool(role, name, args) {
        const { result } = await request(role, "/mcp", {
          jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { project_id: id, ...args } },
        });
        assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
        return result;
      },
      cursor: async agent => (await request("admin", p + "/agents")).agents.find(a => a.agent_id === agent).last_read_seq,
      elapse: ms => metered("elapse", { id, ms }),
      slots: (post, slots) => metered("slots", { id, post, slots }),
    };
  }

  test("each recipient wakes whom the table says, and only a post that differs from it shows the switch", async () => {
    for (const author of seats) {
      const others = seats.filter(s => s !== author);
      const to = others[0];
      for (const [target, wake, expected, shown] of [
        [to, undefined, [to], undefined], [to, true, [to], undefined], [to, false, [], false],
        [author, undefined, [author], undefined], [author, false, [], false],
        ["all", undefined, [], undefined], ["all", false, [], undefined], ["all", true, others, true],
      ]) {
        const b = await create();
        const label = `${author} to ${target}, wake ${wake}`;
        const sent = await b.send(author, target, { wake });
        assert.deepEqual(await b.woken(), expected, label);
        for (const post of [sent, (await b.read("admin")).posts[0], (await b.read(author, "?post_id=1")).posts[0]]) {
          assert.equal(post.wake, shown, label);
          assert.equal(Object.hasOwn(post, "wake"), shown !== undefined, label);
        }
        // One read by each agent clears its wake. A preview clears nothing.
        for (const seat of seats) await b.read(seat, "?ack=false");
        assert.deepEqual(await b.woken(), expected, label);
        for (const seat of seats) await b.read(seat);
        assert.deepEqual(await b.woken(), [], label);
      }
    }
  });

  test("a post to any refuses the switch with a clear error, over REST and MCP, and stores nothing", async () => {
    const b = await create();
    for (const wake of [true, false]) {
      assert.deepEqual(await b.send("codex", "any", { wake }, 400), { error: "wake_not_allowed_for_any" });
      const refused = await b.tool("codex", "board_post", { to: "any", body: "text", wake });
      assert.deepEqual([refused.isError, refused.structuredContent], [true, { error: "wake_not_allowed_for_any" }]);
    }
    for (const wake of [1, 0, null, "", "1", "True", "FALSE", " true", "yes", [true], {}]) {
      assert.deepEqual(await b.send("codex", "all", { wake }, 400), { error: "invalid_arguments" }, JSON.stringify(wake));
    }
    assert.deepEqual((await b.read("admin")).posts, []);
    assert.deepEqual([await b.woken(), await b.offers()], [[], []]);
    const sent = await b.tool("codex", "board_post", { to: "all", body: "text", wake: true });
    assert.deepEqual([sent.isError, sent.structuredContent.wake], [false, true]);
    assert.deepEqual(await b.woken(), ["claude1", "claude2", "cos", "cursor"]);
    await request("admin", b.p + "/archive", {});
    assert.deepEqual(await b.send("codex", "any", { wake: true }, 409), { error: "project_archived" });
  });

  test("a quiet post and an announcement come whole to the reader, and the rest of the page looks as before", async () => {
    const b = await create();
    await b.send("codex", "claude1", { wake: false, body: "quiet" });
    await b.send("codex", "all", { wake: true, body: "announcement" });
    await b.send("claude1", "all", { wake: true, body: "its own" });
    await b.send("codex", "claude2", { wake: false, body: "between two others" });
    await b.send("codex", "any", { body: "open" });
    const page = await b.read("claude1");
    assert.deepEqual(page.posts.map(post => [post.body, post.wake]),
      [["quiet", false], ["announcement", true], [null, undefined], [null, undefined], ["open", undefined]]);
    assert.ok(page.posts.slice(2).every(post => !Object.hasOwn(post, "wake")));
    assert.ok(!Object.hasOwn(page.offers[0], "wake"));
  });

  test("announcements by several authors wake everyone who hasn't read one of somebody else's", async () => {
    const b = await create();
    const feed = async () => Object.fromEntries((await request("poller", "/api/poll")).targeted
      .filter(w => w.project_id === b.id).map(w => [w.agent_id, w.max_post_seq]));
    await b.send("claude1", "all", { wake: true });
    await b.send("codex", "all", { wake: true });
    await b.send("codex", "all", { wake: true });
    await b.send("codex", "all");
    assert.deepEqual(await feed(), { claude1: 3, claude2: 3, codex: 1, cos: 3, cursor: 3 });
    // A normal post counts beside an announcement, whichever is newer.
    await b.send("cursor", "codex");
    await b.send("codex", "cursor", { wake: false });
    assert.deepEqual(await feed(), { claude1: 3, claude2: 3, codex: 5, cos: 3, cursor: 3 });
    await b.read("claude2", "?limit=2");
    await b.read("codex", "?limit=1");
    assert.deepEqual(await feed(), { claude1: 3, claude2: 3, codex: 5, cos: 3, cursor: 3 });
    await b.read("claude2", "?limit=1");
    await b.read("codex");
    assert.deepEqual(await feed(), { claude1: 3, cos: 3, cursor: 3 });
  });

  test("a quiet post that's still unread after 15 minutes wakes its agent, for everything that's waiting", async () => {
    const b = await create();
    const feed = async () => Object.fromEntries((await request("poller", "/api/poll")).targeted
      .filter(w => w.project_id === b.id).map(w => [w.agent_id, w.max_post_seq]));
    await b.send("codex", "claude2", { wake: false });
    await b.send("codex", "cos", { wake: false });
    await b.send("codex", "all");
    await b.elapse(14 * MINUTE);
    await b.send("codex", "claude2", { wake: false });
    assert.deepEqual(await feed(), {});
    // Also cos. The post to all stays quiet for good.
    await b.elapse(MINUTE);
    assert.deepEqual(await feed(), { claude2: 1, cos: 2 });
    // The oldest one decides, so the next quiet post is no new wake.
    await b.elapse(20 * MINUTE);
    assert.deepEqual(await feed(), { claude2: 1, cos: 2 });
    // A normal post takes over, and after it is read, only what the agent hasn't seen counts.
    await b.send("codex", "claude2");
    await b.send("codex", "claude2", { wake: false });
    assert.deepEqual(await feed(), { claude2: 5, cos: 2 });
    await b.read("claude2", "?ack=false");
    assert.deepEqual(await feed(), { claude2: 5, cos: 2 });
    await b.read("claude2", "?limit=5");
    await b.read("cos");
    assert.deepEqual(await feed(), {});
    await b.elapse(15 * MINUTE);
    assert.deepEqual(await feed(), { claude2: 6 });
    await b.read("claude2");
    assert.deepEqual(await feed(), {});
    // An announcement counts like a normal post.
    await b.send("codex", "cursor", { wake: false });
    await b.elapse(15 * MINUTE);
    await b.send("cursor", "all", { wake: true });
    assert.deepEqual(await feed(), { claude1: 8, claude2: 8, codex: 8, cos: 8, cursor: 7 });
  });

  // The real poller for one project, with a clock of its own. The board's clock is moved with elapse.
  function realPoller(b) {
    let time = Date.now();
    const start = time, log = [], state = {};
    const poller = createPoller({
      env: {
        BOARD_URL: `https://${crypto.randomUUID()}.invalid`, TOKEN_POLLER: crypto.randomUUID(), TRUST_ZONE: "zone-a",
        CLAUDE_CONFIG_DIR_ACCT2: "/accounts/two",
      },
      state, now: () => time, log: (event, agent) => { if (event !== "sent") log.push([event, agent]); },
      fetchImpl: async url => {
        const data = await request("poller", url.pathname);
        return Response.json({ ...data, targeted: data.targeted.filter(w => w.project_id === b.id), open_grab_offers: [], escalations: [] });
      },
      run: async () => {
        log.push(["wake", (time - start) / MINUTE]);
        return { code: 0 };
      },
    });
    return { log, state, minutes: async n => { for (let i = 0; i < n * 4; i++) { await poller.tick(); time += MINUTE / 4; } } };
  }

  test("with the real poller, quiet posts that have waited long enough make one wake together", async () => {
    const b = await create();
    const { log, state, minutes } = realPoller(b);
    for (let i = 0; i < 3; i++) {
      await b.send("codex", "claude2", { wake: false });
      await b.elapse(5 * MINUTE);
      await minutes(1);
    }
    assert.deepEqual(log, [["wake", 2]], "one wake, when the first post has waited 15 minutes");
    // The other two get old enough, too, and a normal post arrives. The wake is already on its way.
    await b.elapse(15 * MINUTE);
    await b.send("codex", "claude2");
    await minutes(1);
    assert.equal(log.length, 1);
    await b.read("claude2");
    await minutes(30);
    assert.equal(log.length, 1);
    assert.deepEqual(Object.keys(state), ["rates"]);
  });

  test("with the real poller, quiet posts change no wake and no retry, as long as they are fresh", async () => {
    // The same hour twice: once as it is, once with quiet posts in every gap.
    async function run(quiet) {
      const b = await create();
      const fyi = async () => { if (quiet) await b.send("codex", "claude2", { wake: false }); };
      const { log, state, minutes } = realPoller(b);
      await fyi();
      await minutes(10);
      assert.deepEqual(log, [], "a fresh quiet post alone wakes nobody");
      await b.send("codex", "claude2");
      await fyi();
      await minutes(3);
      await fyi();
      await minutes(9);
      assert.equal(state[b.id + ":claude2:targeted"].attempts, MAX_ATTEMPTS);
      await fyi();
      await minutes(20);
      // The agent reads everything up to the normal post. Only quiet ones are left.
      await b.read("claude2", quiet ? "?limit=2" : "");
      await minutes(20);
      assert.deepEqual(Object.keys(state), ["rates"]);
      const before = log.length;
      await b.send("codex", "claude2");
      await minutes(2);
      assert.equal(log.length, before + 1, "a normal post after quiet ones wakes at once");
      await b.read("claude2");
      await fyi();
      await minutes(10);
      assert.equal(log.length, before + 1);
      return log;
    }
    const plain = await run(false);
    assert.ok(plain.length > MAX_ATTEMPTS);
    assert.deepEqual(await run(true), plain);
  });

  test("the same post sent again is stored once, says so and wakes nobody again", async () => {
    const b = await create();
    await b.send("codex", "claude1");
    const reply_to = 1;
    const post = { title: "t", kind: "status", reply_to, body: "same" };
    for (const [to, extra] of [["claude1", { wake: false }], ["claude1", {}], ["cos", {}], ["all", {}], ["all", { wake: true }], ["any", {}]]) {
      const first = await b.send("codex", to, { ...post, ...extra });
      assert.ok(!Object.hasOwn(first, "duplicate"));
      const again = await b.send("codex", to, { ...post, ...extra }, 200);
      assert.deepEqual(again, { ...first, duplicate: true });
      const mcp = await b.tool("codex", "board_post", { to, ...post, ...extra });
      assert.deepEqual([mcp.isError, mcp.structuredContent], [false, again]);
      // The switch that the rule gives anyway is no difference.
      if (to !== "any" && !Object.hasOwn(extra, "wake")) {
        assert.deepEqual(await b.send("codex", to, { ...post, wake: to !== "all" }, 200), again);
      }
      for (const seat of seats) await b.read(seat);
      await b.send("codex", to, { ...post, ...extra }, 200);
      assert.deepEqual(await b.woken(), []);
    }
    assert.equal((await b.read("admin")).posts.length, 7);
    assert.equal((await b.offers()).length, 1);
    // A repeated task doesn't start its round of offers again: it stays with the last agent.
    await b.slots(7, [["claude1", -2 * MINUTE, -MINUTE], ["claude2", -MINUTE, 0], ["cursor", 0, MINUTE]]);
    await b.send("codex", "any", post, 200);
    assert.deepEqual((await b.offers()).map(w => w.agent_id), ["cursor"]);
    // It shows what has become of it, and isn't offered again.
    const { claim_epoch } = await request("cursor", b.p + "/posts/7/claim", {});
    assert.equal((await b.send("codex", "any", post, 200)).claimed_by, "cursor");
    await request("cursor", b.p + "/posts/7/complete", { claim_epoch, result: "finished" });
    const done = await b.send("codex", "any", post, 200);
    assert.deepEqual([done.id, done.status, done.result, done.duplicate], [7, "done", "finished", true]);
    assert.deepEqual(await b.offers(), []);
  });

  test("a post that differs in one field, or comes after five minutes, is a post of its own", async () => {
    const b = await create();
    const post = { title: "t", kind: "status", reply_to: 1, body: "same" };
    await b.send("codex", "claude1");
    await b.send("codex", "claude1");
    let last = (await b.send("codex", "claude1", post)).id;
    for (const [from, to, extra] of [
      ["cursor", "claude1", {}], ["codex", "claude2", {}], ["codex", "all", {}], ["codex", "any", {}],
      ["codex", "claude1", { body: "same " }], ["codex", "claude1", { title: "T" }], ["codex", "claude1", { title: "" }],
      ["codex", "claude1", { title: undefined }], ["codex", "claude1", { kind: undefined }], ["codex", "claude1", { kind: "task" }],
      ["codex", "claude1", { reply_to: 2 }], ["codex", "claude1", { reply_to: undefined }], ["codex", "claude1", { wake: false }],
      ["codex", "all", { wake: true }],
    ]) {
      const { id, duplicate } = await b.send(from, to, { ...post, ...extra });
      assert.deepEqual([id, duplicate], [++last, undefined], JSON.stringify([from, to, extra]));
    }
    const { id: note } = await b.send("codex", "claude1", { ...post, kind: undefined });
    assert.equal((await b.send("codex", "claude1", { ...post, kind: "note" }, 200)).id, note);
    // The database replaces half an emoji, so only the database can compare it.
    const half = { body: "half \ud83d", title: "\udc4d" };
    const { id } = await b.send("codex", "claude1", half);
    assert.equal((await b.send("codex", "claude1", half, 200)).id, id);

    const first = await b.send("codex", "claude1", post);
    await b.elapse(5 * MINUTE - 10_000);
    assert.equal((await b.send("codex", "claude1", post, 200)).id, first.id);
    for (const seat of seats) await b.read(seat);
    await b.elapse(10_000);
    const later = await b.send("codex", "claude1", post);
    assert.equal(later.id, first.id + 1);
    assert.deepEqual(await b.woken(), ["claude1"]);
    // From now on the new one is the first.
    assert.equal((await b.send("codex", "claude1", post, 200)).id, later.id);
  });

  test("a post that is meant again after another one isn't lost, and a repeat to several agents is still found", async () => {
    const b = await create();
    for (const [to, stop, go, targets] of [
      ["all", { wake: true }, { wake: true }, ["claude2", "codex", "cos", "cursor"]],
      ["all", { wake: true }, {}, ["claude2", "codex", "cos", "cursor"]],
      ["codex", {}, { wake: false }, ["codex"]],
    ]) {
      const again = { body: `Stop (${targets} ${JSON.stringify(go)}).`, ...stop };
      const first = await b.send("claude1", to, again);
      // Somebody else's post in between changes nothing: this is still a repeat.
      await b.send("cursor", to);
      assert.equal((await b.send("claude1", to, again, 200)).id, first.id);
      await b.send("claude1", to, { body: "Go on.", ...go });
      for (const seat of seats) await b.read(seat);
      assert.deepEqual(await b.woken(), []);
      const second = await b.send("claude1", to, again);
      assert.ok(second.id > first.id);
      assert.deepEqual(await b.woken(), targets);
    }
    // It counts only if the post in between reached somebody whom the first one reached.
    const recipients = ["claude2", "codex", "all", "any"];
    for (const to of recipients) {
      for (const between of recipients) {
        const post = { body: `${to}, then ${between}` };
        const first = await b.send("claude1", to, post);
        await b.send("claude1", between);
        const meant = to === between || (to !== "any" && between !== "any" && [to, between].includes("all"));
        assert.equal((await b.send("claude1", to, post, meant ? 201 : 200)).id === first.id, !meant, post.body);
      }
    }
    const everyone = ["claude2", "codex", "cursor", "cos"];
    const sent = [];
    for (const to of everyone) sent.push((await b.send("claude1", to, { body: "the same for each" })).id);
    for (const [i, to] of everyone.entries()) {
      assert.equal((await b.send("claude1", to, { body: "the same for each" }, 200)).id, sent[i]);
    }
  });

  test("a repeat is found behind 49 newer posts of others, and not behind 50", async () => {
    const b = await create();
    const post = { body: "a task" };
    const first = await b.send("codex", "any", post);
    for (let i = 0; i < 49; i++) await b.send("cursor", "all");
    assert.equal((await b.send("codex", "any", post, 200)).id, first.id);
    await b.send("cursor", "all");
    assert.equal((await b.send("codex", "any", post)).id, first.id + 51);
  });

  test("post_ids opens whole posts in ID order, names the ones that are missing and moves no cursor", async () => {
    const b = await create();
    for (const [from, to] of [["codex", "cursor"], ["codex", "claude1"], ["claude1", "all"], ["cos", "claude2"], ["codex", "any"]]) {
      await b.send(from, to, { title: "t" });
    }
    const all = (await b.read("admin")).posts;
    const expected = { posts: [all[0], all[2], all[4]], not_found: [6, 99], did_not_fit: [] };
    for (const role of ["claude1", "cos", "admin"]) {
      assert.deepEqual(await b.read(role, "?post_ids=99,5,1,3,6,3"), expected, role);
    }
    assert.deepEqual(await b.read("poller", "?post_ids=99,5,1,3,6&ack=false"), expected);
    await b.read("poller", "?post_ids=1", 403);
    assert.deepEqual(await b.read("claude1", "?post_ids=7,6"), { posts: [], not_found: [6, 7], did_not_fit: [] });
    assert.equal(await b.cursor("claude1"), 0);
    assert.deepEqual(await b.woken(), ["claude1", "claude2", "cursor"]);

    const many = Array.from({ length: 21 }, (_, i) => i + 1);
    assert.equal((await b.read("claude1", "?post_ids=" + many.slice(0, 20))).not_found.length, 15);
    for (const query of ["post_ids=" + many, "post_ids=", "post_ids=1,", "post_ids=0", "post_ids=1.5", "post_ids=-1", "post_ids=1,x",
      "post_ids=1&post_ids=2", "post_ids=1&post_id=1", "post_ids=1&since_seq=0", "post_ids=1&ack_through=1", "post_ids=" + "9".repeat(20)]) {
      await b.read("claude1", "?" + query, 400);
    }
    await request("admin", b.p + "/archive", {});
    assert.deepEqual(await b.read("claude1", "?post_ids=1,3,5,6,99"), expected);
  });

  test("post_ids keeps the page budget, always returns a post and names what didn't fit", async () => {
    const b = await create();
    const sizes = [300, 9000, 9000, 9000, 300, 16000, 300];
    for (const size of sizes) await b.send("codex", "claude1", { body: "€".repeat(size) + ++count });
    const list = sizes.map((_, i) => i + 1);
    for (const max_bytes of [4096, 20480, 30000, 65536, 262144]) {
      let rest = [...list, 50];
      const seen = [];
      while (rest.length) {
        const query = `?post_ids=${rest}&max_bytes=${max_bytes}`;
        const answer = await b.read("claude1", query);
        assert.ok(answer.posts.length > 0 || rest.length === 1);
        const bytes = Buffer.byteLength(JSON.stringify(answer));
        assert.ok(bytes <= max_bytes || answer.posts.length === 1, `${bytes} of ${max_bytes}`);
        assert.deepEqual([...ids(answer.posts), ...answer.did_not_fit, ...answer.not_found].sort((x, y) => x - y), rest);
        seen.push(...ids(answer.posts));
        rest = answer.did_not_fit;
      }
      assert.deepEqual(seen.sort((x, y) => x - y), list);
    }
    // Without max_bytes, the normal page of 20 KiB holds.
    assert.deepEqual(await b.read("claude1", "?post_ids=1,6,7"), await b.read("claude1", "?post_ids=1,6,7&max_bytes=20480"));
    assert.equal(await b.cursor("claude1"), 0);
  });

  test("post_id, post_ids and wake can be sent as text, and the tool list still shows their types", async () => {
    const switched = await create();
    for (const [to, wake, woken] of [["codex", "false", []], ["codex", "true", ["codex"]], ["all", "false", ["codex"]], ["all", "true", ["claude2", "codex", "cos", "cursor"]]]) {
      const { isError, structuredContent } = await switched.tool("claude1", "board_post", { to, body: `${to} ${wake}`, wake });
      const differs = (to === "all") === (wake === "true");
      assert.deepEqual([isError, structuredContent.wake], [false, differs ? wake === "true" : undefined]);
      assert.deepEqual(await switched.woken(), woken);
    }
    for (const wake of ["true", "false"]) {
      assert.equal((await switched.tool("claude1", "board_post", { to: "any", body: "text", wake })).structuredContent.error, "wake_not_allowed_for_any");
    }

    const b = await create();
    for (let i = 0; i < 3; i++) await b.send("codex", "cursor");
    const all = (await b.read("admin")).posts;
    const open = async args => (await b.tool("claude1", "board_read", args)).structuredContent;
    assert.deepEqual(await open({ post_id: "2" }), { posts: [all[1]] });
    for (const post_ids of [[1, 3], ["1", "3"], "1,3", "1, 3", "[1, 3]", '["1","3"]', [3, "1", 1]]) {
      assert.deepEqual(await open({ post_ids }), { posts: [all[0], all[2]], not_found: [], did_not_fit: [] }, JSON.stringify(post_ids));
    }
    for (const post_ids of [2, "2", [2]]) {
      if (post_ids === 2) assert.deepEqual(await open({ post_ids }), { error: "invalid_arguments" });
      else assert.deepEqual((await open({ post_ids })).posts, [all[1]]);
    }
    for (const args of [{ post_id: "" }, { post_id: "x" }, { post_id: "0" }, { post_id: "-1" }, { post_id: "1.5" }, { post_id: " " }, { post_id: true },
      { post_ids: [] }, { post_ids: "" }, { post_ids: "[]" }, { post_ids: "1;2" }, { post_ids: ["1,2"] }, { post_ids: "{}" }, { post_ids: "null" }, { post_ids: [[1]] },
      { post_id: "1", post_ids: ["1"] }, { post_ids: "1", since_seq: 0 }]) {
      assert.deepEqual(await open(args), { error: "invalid_arguments" }, JSON.stringify(args));
    }
    assert.equal(await b.cursor("claude1"), 0);

    const { tools } = (await request("claude1", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).result;
    const read = tools.find(t => t.name === "board_read").inputSchema;
    assert.deepEqual(read.properties.post_id, { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(read.properties.post_ids, { type: "array", items: read.properties.post_id, minItems: 1, maxItems: 20 });
    assert.deepEqual(read.required, ["project_id"]);
    const send = tools.find(t => t.name === "board_post");
    assert.deepEqual(send.inputSchema.properties.wake, { type: "boolean" });
    assert.deepEqual(send.inputSchema.required, ["project_id", "to", "body"]);
    assert.match(send.description, /true with all wakes everyone else who has a seat, apart from guests.*never for a question, a task, a stop, or a result.*duplicate: true/);
  });
});
