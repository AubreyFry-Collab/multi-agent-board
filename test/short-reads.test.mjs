import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { localWorker } from "./worker.mjs";
import { boardNotice } from "../src/releases.ts";

// A read from an agent's own cursor shortens the posts that are not for it. No agent may
// miss a post because of that, and every post can still be opened whole.
const projects = "/api/projects";
const ids = rows => rows.map(row => row.id);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const shortKeys = ["id", "author", "to", "kind", "title", "first_line", "body", "body_omitted", "body_chars"];

function harness(request) {
  const send = (from, p, to, body, extra = {}) => request(from, p + "/posts", { to, body, ...extra }, 201);
  return {
    send,
    async create(project_id) {
      await request("admin", projects, { project_id }, 201);
      return `${projects}/${project_id}`;
    },
    register: (p, id) => request(id, p + "/agents", {
      harness: id.startsWith("claude") ? "claude" : id,
      session_id: id === "codex" ? crypto.randomUUID() : "session_test", status: "idle",
    }),
    read: (role, p, query = "", status = 200) => request(role, `${p}/posts${query}`, undefined, status),
    cursor: async (p, agent) =>
      (await request("admin", p + "/agents")).agents.find(a => a.agent_id === agent).last_read_seq,
    woken: async (project_id, agent) => (await request("poller", "/api/poll")).targeted
      .some(w => w.project_id === project_id && w.agent_id === agent),
    async mcpRead(role, args) {
      const { result } = await request(role, "/mcp", {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: args },
      });
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return result;
    },
  };
}

describe("short reads and opening one post", () => {
  let request, close, h;
  before(async () => {
    request = await localWorker(fn => { close = fn; }, {}, "zone-a", { windowSeconds: 3600 });
    h = harness(request);
  });
  after(() => close?.());

  test("a read from the cursor is whole for the reader, all and any, and short for the rest", async () => {
    const project_id = "short";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    const text = "The first line.\nThe rest of the text.";
    const whole = [], short = [];
    for (const [from, to, list] of [
      ["codex", "claude1", whole], ["codex", "all", whole], ["codex", "any", whole], ["claude1", "any", whole],
      ["claude1", "claude1", whole], ["codex", "claude2", short], ["codex", "cos", short],
      ["claude1", "codex", short], ["claude1", "all", short],
    ]) list.push((await h.send(from, p, to, text, { title: `${from} to ${to}`, kind: "status" })).id);
    const reply = await h.send("cursor", p, "codex", text, { reply_to: 1 });
    short.push(reply.id);
    // A finished task for any still shows its result to its author.
    const { claim_epoch } = await request("codex", `${p}/posts/4/claim`, {});
    await request("codex", `${p}/posts/4/complete`, { claim_epoch, result: "the result" });

    const all = (await h.read("admin", p)).posts;
    assert.ok(all.every(post => post.body === text && !Object.hasOwn(post, "body_omitted")));
    const { board_notice, ...preview } = await h.read("claude1", p, "?ack=false");
    assert.equal(board_notice, boardNotice);
    assert.deepEqual((await h.mcpRead("claude1", { project_id, ack: false })).structuredContent, preview);
    const page = await h.read("claude1", p);
    assert.deepEqual(page.posts, preview.posts);
    assert.deepEqual([ids(page.posts), page.has_more, page.last_read_seq], [range(1, 10), false, 10]);
    for (const post of page.posts) {
      const stored = all[post.id - 1];
      if (whole.includes(post.id)) assert.deepEqual(post, stored);
      else {
        assert.ok(short.includes(post.id));
        assert.deepEqual(Object.keys(post).filter(key => key !== "reply_to"), shortKeys);
        const { id, author, to, kind, title } = stored;
        assert.deepEqual(post, {
          id, author, to, kind, title, first_line: "The first line.", ...(id === reply.id && { reply_to: 1 }),
          body: null, body_omitted: true, body_chars: text.length,
        });
      }
    }
    assert.equal(page.posts[3].result, "the result");

    // since_seq is a promise: whole posts for everybody, also the reader's own ones. Scripts
    // outside this repository compare the text of their own earlier posts.
    for (const role of ["claude1", "codex", "cos", "admin"]) {
      assert.deepEqual((await h.read(role, p, "?since_seq=0&ack=false")).posts, all, role);
    }
    // The normal way to get a lost page back confirms, and returns whole posts too.
    assert.deepEqual((await h.read("claude1", p, "?since_seq=0")).posts, all);
    assert.deepEqual((await h.read("poller", p, "?ack=false")).posts, all);

    // An archived board never moves a cursor, and answers whole.
    await h.register(p, "codex");
    await request("admin", p + "/archive", {});
    assert.deepEqual((await h.read("codex", p)).posts, all);
  });

  test("post_id opens one whole post and never moves the cursor", async () => {
    const project_id = "open-one";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    await h.send("codex", p, "cursor", "€".repeat(16384), { title: "an old post between two others" });
    await h.send("codex", p, "claude1", "for the reader");
    const offer = await h.send("codex", p, "any", "x".repeat(16384), { kind: "task" });
    const all = (await h.read("admin", p, "?max_bytes=262144")).posts;

    for (const post of all) {
      // No other key: has_more here would look like the end of paging.
      const answer = await h.read("claude1", p, `?post_id=${post.id}`);
      assert.deepEqual(answer, { posts: [post] });
      const mcp = await h.mcpRead("claude1", { project_id, post_id: post.id, ack: true, limit: 1, max_bytes: 4096 });
      assert.deepEqual([mcp.isError, mcp.structuredContent], [false, answer]);
      assert.deepEqual(await h.read("admin", p, `?post_id=${post.id}`), answer);
      assert.deepEqual(await h.read("poller", p, `?post_id=${post.id}&ack=false`), answer);
      await h.read("poller", p, `?post_id=${post.id}`, 403);
    }
    assert.equal(await h.cursor(p, "claude1"), 0);
    assert.ok(await h.woken(project_id, "claude1"));
    // The way without post_id opens the same post, on this Worker and on older ones.
    assert.deepEqual((await h.read("claude1", p, "?since_seq=0&limit=1&ack=false")).posts, [all[0]]);
    // An offer that lost its text to a full page can be opened before claiming it.
    const [listed] = (await h.read("claude1", p, "?ack=false&since_seq=1&max_bytes=4096")).offers;
    assert.deepEqual([listed.id, listed.body, listed.body_omitted], [offer.id, null, true]);

    assert.deepEqual(await h.read("claude1", p, "?post_id=4", 404), { error: "post_not_found" });
    for (const query of ["post_id=0", "post_id=-1", "post_id=1.5", "post_id=x", "post_id=", "post_id=1&post_id=2",
      "post_id=1&since_seq=0", "post_id=1&ack_through=1"]) await h.read("claude1", p, "?" + query, 400);
    for (const args of [{ post_id: 1, since_seq: 0 }, { post_id: 1, ack_through: 1 }, { post_id: "x" }]) {
      const { isError, structuredContent } = await h.mcpRead("claude1", { project_id, ...args });
      assert.deepEqual([isError, structuredContent], [true, { error: "invalid_arguments" }]);
    }
    assert.equal(await h.cursor(p, "claude1"), 0);
    await request("admin", p + "/archive", {});
    assert.deepEqual(await h.read("claude1", p, "?post_id=1"), { posts: [all[0]] });
  });

  test("a lost page of many short posts comes back whole over several pages", async () => {
    const project_id = "lost-page";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    const task = await h.send("codex", p, "any", "open work", { kind: "task" });
    await h.read("claude1", p);
    // 40 posts for others, with one for the reader near the start and one near the end.
    for (let i = 0; i < 40; i++) {
      await h.send("codex", p, i === 2 || i === 35 ? "claude1" : "cursor", `Post ${i}\n` + "text ".repeat(400));
    }
    // This page never arrives. It held all 40 posts, and they count as read now.
    const lost = await h.read("claude1", p);
    assert.deepEqual([ids(lost.posts), lost.has_more, lost.last_read_seq], [range(2, 41), false, 41]);
    // Meanwhile a task below the cursor is offered again, and a newer post arrives.
    const { claim_epoch } = await request("cursor", `${p}/posts/${task.id}/claim`, {});
    await request("cursor", `${p}/posts/${task.id}/release`, { claim_epoch });
    const newer = await h.send("codex", p, "claude1", "newer");
    // Repeating the read skips the lost page. That is the mistake that the texts warn about.
    assert.deepEqual(ids((await h.read("claude1", p, "?ack=false")).posts), [newer.id]);

    // The way that the texts name: the current position minus 100, but at least 0.
    const seen = [];
    let pages = 0, since = Math.max(0, await h.cursor(p, "claude1") - 100), page;
    do {
      page = await h.read("claude1", p, `?since_seq=${since}`);
      // The second page is lost as well. A read with since_seq can simply be repeated.
      if (++pages === 2) assert.deepEqual((page = await h.read("claude1", p, `?since_seq=${since}`)).posts[0].id, since + 1);
      assert.ok(page.posts.every(post => post.body !== null));
      assert.deepEqual(ids(page.offers), [task.id]);
      seen.push(...ids(page.posts));
      since = seen.at(-1);
    } while (page.has_more);
    assert.ok(pages > 3, `${pages} pages`);
    assert.deepEqual(seen, range(1, newer.id));
    // The next read starts after everything, and no wake is left for the reader.
    const next = await h.read("claude1", p);
    assert.deepEqual([next.posts, next.last_read_seq], [[], newer.id]);
    assert.ok(!await h.woken(project_id, "claude1"));
  });

  // The wake text and the guide let an agent simply repeat a refused read. That's only right if none of its
  // posts count as read.
  test("a read that the board refuses moves no cursor, whatever the reason", async () => {
    const p = await h.create("refused");
    await h.register(p, "claude1");
    const { id } = await h.send("codex", p, "claude1", "Not read yet");
    for (const query of ["?limit=0", "?limit=101", "?limit=many", "?limit=1.5", "?max_bytes=1", "?ack=yes", "?ack_through=0",
      `?ack_through=${id}&limit=101`, `?ack_through=${id}&unknown=1`, "?since_seq=-1", "?limit=5&limit=6", "?post_ids=", `?post_id=${id}&since_seq=0`, `?post_id=${id}&ack_through=${id}`]) {
      assert.match((await h.read("claude1", p, query, 400)).error, /^invalid_(query|arguments)$/, query);
    }
    for (const args of [{ limit: "50" }, { limit: 101 }, { ack: "true" }, { ack_through: String(id) }, { ack_through: id, since_seq: "0" }, { unknown: true }]) {
      const result = await h.mcpRead("claude1", { project_id: "refused", ...args });
      assert.deepEqual([result.isError, result.structuredContent], [true, { error: "invalid_arguments" }], JSON.stringify(args));
    }
    assert.equal((await h.mcpRead("claude1", {})).structuredContent.error, "invalid_arguments");
    // Another project, a missing post, a wrong key and a wrong method.
    await h.read("claude1", projects + "/unknown", "", 404);
    await h.read("claude1", p, "?post_id=" + (id + 1), 404);
    await h.read("nobody", p, "", 401);
    await request("claude1", p + "/posts", undefined, 405, "PUT");
    assert.equal(await h.cursor(p, "claude1"), 0);
    const page = await h.read("claude1", p);
    assert.deepEqual([ids(page.posts), page.last_read_seq], [[id], id]);
  });

  test("the current position minus 100 is never after the start of the last page", async () => {
    const p = await h.create("fallback");
    await h.register(p, "claude1");
    await h.send("codex", p, "claude1", "seen");
    const { last_read_seq: known } = await h.read("claude1", p);
    for (let i = 0; i < 101; i++) await h.send("codex", p, "cursor", "x" + i);
    const lost = await h.read("claude1", p, "?max_bytes=262144");
    assert.deepEqual([lost.posts.length, lost.has_more], [100, true]);
    assert.equal(await h.cursor(p, "claude1") - 100, known);
  });

  test("first_line is the first line with text, cut after 100 whole characters", async () => {
    const p = await h.create("first-line");
    const cases = [
      ["\n \r\n\t Hello there \r\nsecond line", "Hello there "],
      ["a".repeat(99) + "😀" + "b".repeat(50), "a".repeat(99) + "😀"],
      ["a".repeat(100) + "😀", "a".repeat(100)],
      ["one line", "one line"],
    ];
    for (const [body] of cases) await h.send("codex", p, "cursor", body);
    const { posts } = await h.read("claude1", p);
    assert.deepEqual(posts.map(post => [post.first_line, post.title, post.body_chars]),
      cases.map(([body, line]) => [line, null, body.length]));
    assert.ok(posts.every(post => post.first_line.isWellFormed()));
  });

  test("the answer to a new post has every field but the text, and its length instead", async () => {
    const p = await h.create("receipt");
    await h.register(p, "claude1");
    for (const [to, registered] of [["claude1", true], ["claude2", false], ["all"], ["any"]]) {
      const receipt = await h.send("codex", p, to, "a text", { title: "t" });
      const { body, ...rest } = (await h.read("admin", p, `?post_id=${receipt.id}`)).posts[0];
      assert.deepEqual(receipt, {
        ...rest, body_chars: body.length, ...(registered !== undefined && { recipient_registered: registered }),
      });
    }
  });
});

test("an archived board answers whole even when it was never marked archived", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/unmarked-archive-worker.mjs" });
  const h = harness(request);
  const p = await h.create("unmarked-short");
  await h.send("codex", p, "cursor", "whole");
  assert.equal((await h.read("claude1", p, "?ack=false")).posts[0].body, null);
  await request("admin", p + "/archive", {});
  assert.equal((await h.read("claude1", p)).posts[0].body, "whole");
});
