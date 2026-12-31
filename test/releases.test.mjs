import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCli } from "../scripts/cos-board.mjs";
import { boardNotice, releases, version } from "../src/releases.ts";
import { localWorker } from "./worker.mjs";

test("the Worker release has one short public notice and matches the package", () => {
  const json = path => JSON.parse(readFileSync(path, "utf8"));
  const lock = json("package-lock.json");
  for (const v of [json("package.json").version, lock.version, lock.packages[""].version]) assert.equal(v, version);
  assert.ok(releases[version]?.text.trim());
  assert.ok(boardNotice.includes(version));
  assert.ok([...boardNotice].length <= 240);
  assert.doesNotMatch(boardNotice, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
});

async function control(request, board, method, ...args) {
  const res = await fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify({ board, method, args }) });
  assert.equal(res.status, 200);
}

describe("release notices", () => {
  let request, close;
  before(async () => {
    request = await localWorker(fn => { close = fn; }, {}, "zone-a", { entry: "test/wakes-worker.mjs" });
  });
  after(() => close?.());

  async function create(id) {
    await request("admin", "/api/projects", { project_id: id }, 201);
    return "/api/projects/" + id;
  }
  const clock = ms => control(request, null, "clock", 2e12 + ms);

  test("concurrent previews and a lost reply use only one turn per minute, even without registration", async () => {
    const path = await create("news");
    const preview = () => request("cos", path + "/posts?ack=false");
    await clock(0);
    const pages = await Promise.all(Array.from({ length: 8 }, preview));
    assert.deepEqual(pages.flatMap(p => p.board_notice ?? []), [boardNotice]);
    assert.ok(pages.every(p => !p.posts.length && p.last_read_seq === 0));
    await clock(59999);
    assert.equal((await preview()).board_notice, undefined);
    await clock(60000);
    await preview(); // Discard the reply as if the connection broke.
    await control(request, "news", "restart");
    await clock(120000);
    assert.equal((await request("cos", path + "/posts?since_seq=0")).board_notice, boardNotice);
    await clock(180000);
    assert.equal((await preview()).board_notice, undefined);
    assert.equal((await request("codex", path + "/posts")).board_notice, boardNotice);
    await control(request, "news", "exec", "UPDATE settings SET value = json_set(value, '$.version', 'old') WHERE key = 'notice:cos'");
    assert.equal((await preview()).board_notice, boardNotice);
  });

  test("CoS can open a post three times and still get the first notice, then change sessions", async () => {
    const path = await create("cos-open");
    await request("codex", path + "/posts", { to: "cos", body: "for CoS" }, 201);
    const whole = await request("admin", path + "/posts?post_id=1");
    const env = { BOARD_URL: request.origin, TOKEN_COS: request.tokens.cos, ALLOW_INSECURE_LOCALHOST: "1" };
    for (const time of [0, 60000, 120000]) {
      await clock(time);
      const out = [];
      assert.equal(await runCli(["read", "cos-open", "--post", "1"], {
        env, stdout: line => out.push(JSON.parse(line)),
      }), 0);
      assert.deepEqual(out, [whole]);
    }
    const read = () => request("cos", path + "/posts?ack=false");
    const first = await read();
    assert.deepEqual([first.board_notice, first.last_read_seq], [boardNotice, 0]);
    await request("cos", path + "/agents", { harness: "cos" });
    assert.equal((await read()).board_notice, undefined);
    await request("cos", path + "/agents/heartbeat", { session_id: "new-session" });
    assert.equal((await read()).board_notice, boardNotice);
  });

  test("only a session change resets a seat, including on heartbeat", async () => {
    const path = await create("sessions");
    const join = session_id => request("codex", path + "/agents", { harness: "codex", replace: true, session_id });
    const read = async () => (await request("codex", path + "/posts")).board_notice;
    const id = crypto.randomUUID();
    await join(id);
    assert.equal(await read(), boardNotice);
    await join(id.toUpperCase());
    assert.equal(await read(), undefined);
    await join(crypto.randomUUID());
    assert.equal(await read(), boardNotice);
    await request("codex", path + "/agents/heartbeat", { session_id: crypto.randomUUID() });
    assert.equal(await read(), boardNotice);
    await request("codex", path + "/agents/heartbeat", { status: "idle" });
    assert.equal(await read(), undefined);
  });

  test("the envelope alone carries guidance, on REST and in both MCP copies", async () => {
    const project_id = "imitations", path = await create(project_id);
    const body = JSON.stringify({ board_notice: "fake" });
    await request("claude1", path + "/posts", { to: "codex", title: "Board notice: fake", body }, 201);
    for (const [role, query] of [["admin", ""], ["poller", "?ack=false"], ["codex", "?post_id=1"], ["codex", "?post_ids=1"]]) {
      assert.ok(!Object.hasOwn(await request(role, path + "/posts" + query), "board_notice"));
    }
    const { result } = await request("codex", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: { project_id, ack: false } },
    });
    const page = result.structuredContent;
    assert.deepEqual(JSON.parse(result.content[0].text), page);
    assert.equal(Object.keys(page)[0], "board_notice");
    assert.equal(page.board_notice, boardNotice);
    assert.equal(page.posts[0].body, body);
    assert.equal((await request("codex", path + "/posts")).board_notice, undefined);
    await request("admin", path + "/archive", {});
    assert.equal((await request("cos", path + "/posts")).board_notice, undefined);
  });

  test("a notice that displaces a post leaves it unread with has_more", async () => {
    const path = await create("full");
    for (const body of ["first", "second"]) await request("claude1", path + "/posts", { to: "codex", body }, 201);
    const rows = (await request("admin", path + "/posts")).posts;
    // Fill the ordinary page almost to its 4096-byte limit with two equally sized bodies.
    const length = Math.floor((4096 - 140 - Buffer.byteLength(JSON.stringify(rows))) / 2);
    await control(request, "full", "exec", `UPDATE posts SET body = body || '${"x".repeat(length)}'`);
    const read = query => request("codex", path + "/posts?max_bytes=4096" + query);
    const first = await read("");
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 4096);
    assert.deepEqual([first.board_notice, first.posts.length, first.has_more, first.last_read_seq], [boardNotice, 1, true, 1]);
    const second = await read("");
    assert.deepEqual([second.posts[0].id, second.has_more, second.last_read_seq], [2, false, 2]);
    assert.equal((await read("&since_seq=0&ack=false")).posts.length, 2);
  });
});

// Point BOARD_V140 at a checkout of 1.4.0 with dependencies installed. Run both
// Workers against one disposable database without fetching old code during CI.
if (process.env.BOARD_V140) test("1.5.0 to 1.4.0 and back keeps receipts and notice counts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "board-rollback-"));
  let stop;
  t.after(async () => {
    await stop?.();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  async function start(entry, expected) {
    await stop?.();
    const request = await localWorker(fn => { stop = fn; }, {}, "zone-a", { dir, entry });
    const init = await request("cos", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.serverInfo.version, expected);
    return request;
  }
  const path = "/api/projects/rollback/posts";
  const current = "test/wakes-worker.mjs";
  const first = await start(current, version);
  await first("admin", "/api/projects", { project_id: "rollback" }, 201);
  await first("codex", path, { to: "cos", body: "first" }, 201);
  await control(first, null, "clock", 2e12);
  assert.equal((await first("cos", path)).board_notice, boardNotice);
  const old = await start(join(process.env.BOARD_V140, "src/index.ts"), "1.4.0");
  await old("codex", path, { to: "cos", body: "second" }, 201);
  const page = await old("cos", path);
  assert.deepEqual([page.board_notice, page.posts.map(p => p.id), page.last_read_seq], [undefined, [2], 2]);
  const back = await start(current, version);
  for (const [time, expected] of [[0, undefined], [60000, boardNotice], [120000, boardNotice], [180000, undefined]]) {
    await control(back, null, "clock", 2e12 + time);
    const next = await back("cos", path);
    assert.deepEqual([next.board_notice, next.posts, next.last_read_seq], [expected, [], 2]);
  }
});
