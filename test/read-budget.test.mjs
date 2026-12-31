import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { localWorker } from "./worker.mjs";
import { boardNotice } from "../src/releases.ts";

// Regression tests for the pre-publication review of board_read: a read stays within a
// byte budget, lists a bounded number of offers, and never acknowledges a post it did
// not return.
const projects = "/api/projects";
const poll = "/api/poll";
const defaultBudget = 20_480;
const maxBudget = 256 * 1024;
const mebibyte = 1024 * 1024;
// The largest bodies the schema accepts, 16,384 code points each. A lone surrogate is
// stored as three replacement characters and comes back as nine UTF-8 bytes.
const big = {
  surrogate: "\ud800".repeat(16384), control: "\u0001".repeat(16384),
  euro: "€".repeat(16384), ascii: "a".repeat(16384),
};
const ids = rows => rows.map(row => row.id);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

function harness(request) {
  let sent = 0;
  // A response exactly as sent: status, size in bytes and parsed JSON.
  async function wire(role, path, body) {
    const response = await fetch(new URL(path, request.origin), {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${request.tokens[role]}`, "content-type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, bytes: bytes.length, data: JSON.parse(new TextDecoder().decode(bytes)) };
  }
  return {
    async create(project_id) {
      await request("admin", projects, { project_id }, 201);
      return `${projects}/${project_id}`;
    },
    register: (p, id) => request(id, p + "/agents", {
      harness: id.startsWith("claude") ? "claude" : id,
      session_id: id === "codex" ? crypto.randomUUID() : "session_test", status: "idle",
    }),
    // The answer has the length of the stored text instead of the text. Give the whole row back.
    // The board stores the same post only once within five minutes, so each has its own title.
    async post(p, to, body = "untrusted text", extra = {}) {
      const { body_chars, ...row } = await request("codex", p + "/posts", { to, body, title: "post " + ++sent, ...extra }, 201);
      assert.equal(body_chars, body === big.surrogate ? 3 * body.length : body.length);
      return { ...row, body };
    },
    cursor: async (p, agent) =>
      (await request("admin", p + "/agents")).agents.find(a => a.agent_id === agent).last_read_seq,
    woken: async (project_id, agent) => (await request("poller", poll)).targeted
      .some(w => w.project_id === project_id && w.agent_id === agent),
    read: (role, p, query = "") => wire(role, `${p}/posts${query}`),
    // The same read through MCP. bytes is the size of the whole JSON-RPC response.
    async mcpRead(role, args) {
      const { status, bytes, data } = await wire(role, "/mcp", {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_read", arguments: args },
      });
      assert.equal(status, 200);
      const { content, structuredContent, isError } = data.result;
      assert.deepEqual(JSON.parse(content[0].text), structuredContent);
      return { bytes, isError, data: structuredContent, result: data.result };
    },
  };
}

describe("byte-budgeted reads, bounded offers and receipts", () => {
  let request, close, h;
  // A long offer window keeps every open-grab post offered to the one registered reader.
  before(async () => {
    request = await localWorker(fn => { close = fn; }, {}, "zone-a", { windowSeconds: 3600 });
    h = harness(request);
  });
  after(() => close?.());

  test("pages of maximum-size posts stay within the maximum budget and deliver every post once, in order", async () => {
    const project_id = "budget";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    const bodies = Object.values(big);
    for (let i = 0; i < 100; i++) await h.post(p, "all", bodies[i % bodies.length]);
    let seen = 0;
    let pages = 0;
    for (let has_more = true; has_more; pages++) {
      // Alternate transports: both follow the same cursor and the same budget.
      const viaMcp = pages % 2 === 1;
      const page = viaMcp ? await h.mcpRead("claude1", { project_id, max_bytes: maxBudget })
        : await h.read("claude1", p, `?max_bytes=${maxBudget}`);
      if (viaMcp) assert.ok(page.bytes < mebibyte, `MCP response of ${page.bytes} bytes`);
      else assert.equal(page.status, 200);
      // REST sends the data as the body. MCP wraps the same data, so measure it there.
      const bytes = viaMcp ? Buffer.byteLength(JSON.stringify(page.data)) : page.bytes;
      assert.ok(bytes <= maxBudget, `page of ${bytes} bytes`);
      const { posts } = page.data;
      assert.ok(posts.length >= 1);
      assert.deepEqual(ids(posts), range(seen + 1, seen + posts.length));
      for (const row of posts) assert.equal(row.body.length, row.id % 4 === 1 ? 3 * 16384 : 16384);
      seen += posts.length;
      assert.equal(page.data.has_more, seen < 100);
      assert.equal(page.data.last_read_seq, seen);
      assert.equal(await h.cursor(p, "claude1"), seen);
      has_more = page.data.has_more;
    }
    assert.equal(seen, 100);
    // The budget, not a fixed count, ends each page: posts share a page when they fit.
    assert.ok(pages > 10 && pages < 100, `${pages} pages`);
    assert.deepEqual((await h.read("claude1", p)).data,
      { posts: [], has_more: false, last_read_seq: 100, offers: [], offers_more: 0 });
  });

  test("REST and MCP default to 20 KiB and accept smaller and larger max_bytes", async () => {
    const project_id = "max-bytes";
    const p = await h.create(project_id);
    for (let i = 0; i < 30; i++) await h.post(p, "all", "x".repeat(1000));
    // Compare pages after the first read has shown the release notice.
    assert.equal((await h.read("claude1", p, "?ack=false")).data.board_notice, boardNotice);
    async function preview(max_bytes) {
      const query = max_bytes === undefined ? "?ack=false" : `?ack=false&max_bytes=${max_bytes}`;
      const rest = await h.read("claude1", p, query);
      const mcp = await h.mcpRead("claude1", { project_id, ack: false, max_bytes });
      assert.equal(rest.status, 200, query);
      assert.equal(mcp.isError, false, query);
      assert.deepEqual(mcp.data, rest.data, query);
      assert.ok(rest.bytes <= (max_bytes ?? defaultBudget), `${rest.bytes} bytes for ${query}`);
      return rest.data;
    }
    const page = await preview();
    assert.deepEqual(page, await preview(defaultBudget));
    assert.equal(page.has_more, true);
    const larger = await preview(32768);
    assert.ok(larger.posts.length > page.posts.length && larger.has_more);
    const all = await preview(maxBudget);
    assert.equal(all.posts.length, 30);
    assert.equal(all.has_more, false);
    assert.ok(all.posts.length > larger.posts.length);
    const small = await h.read("claude1", p, "?ack=false&max_bytes=4096");
    assert.equal(small.status, 200);
    assert.ok(small.bytes <= 4096, `${small.bytes} bytes`);
    assert.ok(small.data.posts.length >= 2 && small.data.posts.length < 30);
    assert.deepEqual(small.data.posts, all.posts.slice(0, small.data.posts.length));
    assert.equal(small.data.has_more, true);
    const medium = await h.read("claude1", p, "?ack=false&max_bytes=16384");
    assert.ok(medium.bytes <= 16384, `${medium.bytes} bytes`);
    assert.ok(medium.data.posts.length > small.data.posts.length && medium.data.has_more);
    assert.ok(page.posts.length > medium.data.posts.length);
    // limit still caps the count when the budget has room.
    assert.equal((await h.read("claude1", p, "?ack=false&max_bytes=16384&limit=2")).data.posts.length, 2);

    const invalid = { error: "invalid_arguments" };
    for (const max_bytes of [0, 1, 4095, maxBudget + 1, 1e9, -4096, 4096.5]) {
      const rest = await h.read("claude1", p, `?ack=false&max_bytes=${max_bytes}`);
      assert.deepEqual([rest.status, rest.data], [400, invalid], `max_bytes=${max_bytes}`);
      const mcp = await h.mcpRead("claude1", { project_id, ack: false, max_bytes });
      assert.deepEqual([mcp.isError, mcp.data], [true, invalid], `max_bytes: ${max_bytes}`);
    }
    assert.deepEqual((await h.mcpRead("claude1", { project_id, max_bytes: "4096" })).data, invalid);
    for (const query of ["?max_bytes=lots", "?max_bytes=", "?max_bytes=4096&max_bytes=8192"]) {
      assert.equal((await h.read("claude1", p, query)).status, 400, query);
    }
    // None of this moved the reader's cursor.
    assert.equal((await h.read("claude1", p, "?ack=false&limit=1")).data.last_read_seq, 0);

    // A page stops before a post that does not fit, and a post that cannot fit any
    // page is still delivered, alone.
    const huge = await h.post(p, "all", big.control);
    await h.post(p, "all", "after");
    const stop = await h.read("claude1", p, `?ack=false&max_bytes=4096&since_seq=${huge.id - 2}`);
    assert.deepEqual(ids(stop.data.posts), [huge.id - 1]);
    assert.equal(stop.data.has_more, true);
    assert.ok(stop.bytes <= 4096);
    const alone = await h.read("claude1", p, `?ack=false&max_bytes=4096&since_seq=${huge.id - 1}`);
    assert.deepEqual(ids(alone.data.posts), [huge.id]);
    assert.equal(alone.data.posts[0].body, big.control);
    assert.equal(alone.data.has_more, true);
  });

  test("a post over 20 KiB gets its own default page and the next read advances", async () => {
    const p = await h.create("default-oversize");
    const large = await h.post(p, "all", "€".repeat(7000));
    const after = await h.post(p, "all", "after");
    assert.ok(Buffer.byteLength(large.body) > defaultBudget);
    const first = await h.read("claude1", p);
    assert.deepEqual(first.data.posts, [large]);
    assert.equal(first.data.has_more, true);
    assert.equal(first.data.last_read_seq, large.id);
    const next = await h.read("claude1", p);
    assert.deepEqual(next.data.posts, [after]);
    assert.equal(next.data.has_more, false);
    assert.equal(next.data.last_read_seq, after.id);
  });

  test("ordinary default MCP pages stay under 50,000 characters and deliver every post once in order", async () => {
    const project_id = "default-pages";
    const p = await h.create(project_id);
    const count = 40;
    for (let i = 0; i < count; i++) await h.post(p, "all", 'The "build" finished.\n'.repeat(50));
    const seen = [];
    let pages = 0;
    while (seen.length < count) {
      const { data, result } = await h.mcpRead("claude1", { project_id });
      const chars = JSON.stringify(result).length;
      assert.ok(chars < 50_000, `MCP result of ${chars} characters`);
      assert.ok(Buffer.byteLength(JSON.stringify(data)) <= defaultBudget);
      assert.ok(data.posts.length > 0);
      seen.push(...ids(data.posts));
      assert.equal(data.last_read_seq, seen.length);
      assert.equal(data.has_more, seen.length < count);
      pages++;
    }
    assert.ok(pages > 1);
    assert.deepEqual(seen, range(1, count));
  });

  test("the largest post the board can hold is returned alone and stays under 1 MiB through MCP", async () => {
    const project_id = "largest";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    const row = await h.post(p, "any", big.surrogate, { title: "\ud800".repeat(300) });
    const url = `${p}/posts/${row.id}`;
    const claim = await request("cursor", url + "/claim", {});
    await request("cursor", url + "/release", { claim_epoch: claim.claim_epoch, reason: big.surrogate });
    const again = await request("cursor", url + "/claim", {});
    await request("cursor", url + "/complete", { claim_epoch: again.claim_epoch, result: big.surrogate });
    // Twenty offers of quotes, the text MCP has to escape most, four times the maximum offers' share.
    for (let i = 0; i < 20; i++) await h.post(p, "any", '"'.repeat(3300));
    const page = await h.read("claude1", p, "?ack=false");
    const defaultOfferBytes = Buffer.byteLength(JSON.stringify(page.data.offers));
    assert.ok(defaultOfferBytes <= defaultBudget / 8, `${defaultOfferBytes} bytes of offers`);
    assert.ok(page.data.offers.some(offer => offer.body_omitted));
    const rest = await h.read("claude1", p, `?ack=false&max_bytes=${maxBudget}`);
    assert.deepEqual(ids(rest.data.posts), [row.id]);
    assert.equal(rest.data.has_more, true);
    assert.ok(rest.bytes > maxBudget);
    // Beside a post that already exceeds the budget, offers fill their eighth and get no more.
    const { offers } = rest.data;
    const offerBytes = Buffer.byteLength(JSON.stringify(offers));
    assert.ok(offerBytes <= maxBudget / 8 && offerBytes > 0.9 * maxBudget / 8, `${offerBytes} bytes of offers`);
    assert.deepEqual(ids(offers), range(row.id + 1, row.id + 20));
    assert.deepEqual(offers.map(o => o.body_omitted ? null : o.body.length), [3300, 3300, 3300, 3300, ...Array(16).fill(null)]);
    const mcp = await h.mcpRead("claude1", { project_id, ack: false, max_bytes: maxBudget });
    assert.deepEqual(mcp.data, rest.data);
    assert.ok(mcp.bytes < mebibyte, `MCP response of ${mcp.bytes} bytes`);
    const next = await h.read("claude1", p, `?ack=false&since_seq=${row.id}&max_bytes=${maxBudget}`);
    assert.deepEqual(ids(next.data.posts), range(row.id + 1, row.id + 20));
  });

  test("offers keep their text while the response has room and give it up only to a full page", async () => {
    const project_id = "offer-room";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    // Two bodies that together fill an eighth of a 32 KiB response, a short one with a
    // long title, and a multi-byte one that is larger than the default eighth on its own.
    const rows = [
      await h.post(p, "any", "a".repeat(1750)), await h.post(p, "any", "b".repeat(1750)),
      await h.post(p, "any", "short", { title: "t".repeat(100) }), await h.post(p, "any", "€".repeat(14000)),
    ];
    // With enough room, each offer includes all its text.
    const roomy = await h.read("claude1", p, `?ack=false&max_bytes=${maxBudget}`);
    assert.deepEqual([roomy.data.offers, roomy.data.offers_more], [rows, 0]);
    assert.ok(roomy.bytes <= maxBudget, `${roomy.bytes} bytes`);
    const { board_notice, ...page } = roomy.data;
    assert.equal(board_notice, boardNotice);
    assert.deepEqual((await h.mcpRead("claude1", { project_id, ack: false, max_bytes: maxBudget })).data, page);

    // Once posts fill the page, offers fall back to their guaranteed eighth of it.
    for (let i = 0; i < 90; i++) await h.post(p, "all", "backlog ".repeat(12));
    const max_bytes = 32768;
    const full = await h.read("claude1", p, `?ack=false&since_seq=${rows[3].id}&max_bytes=${max_bytes}`);
    assert.ok(full.bytes <= max_bytes && full.bytes > max_bytes - 1024, `${full.bytes} bytes`);
    assert.ok(full.data.posts.length < 90 && full.data.has_more);
    const { offers } = full.data;
    assert.ok(Buffer.byteLength(JSON.stringify(offers)) <= max_bytes / 8);
    // Every offer is still listed: an earlier body never costs a later offer its place.
    assert.deepEqual([ids(offers), full.data.offers_more], [ids(rows), 0]);
    // Text is given back in post ID order while it fits, and a row with little text stays whole.
    assert.deepEqual([offers[0], offers[2]], [rows[0], rows[2]]);
    for (const i of [1, 3]) {
      assert.deepEqual(offers[i], { ...rows[i], body: null, result: null, release_reason: null, body_omitted: true });
    }
  });

  test("a shortened offer drops its release reason too, and the follow-up read returns it", async () => {
    const p = await h.create("re-offered");
    await h.register(p, "claude1");
    const row = await h.post(p, "any", "handed back");
    const claim = await request("cursor", `${p}/posts/${row.id}/claim`, {});
    await request("cursor", `${p}/posts/${row.id}/release`, { claim_epoch: claim.claim_epoch, reason: big.euro });
    // With room, the reader is told why the post came back, as before.
    const [whole] = (await h.read("claude1", p, `?ack=false&max_bytes=${maxBudget}`)).data.offers;
    assert.deepEqual([whole.id, whole.body, whole.release_reason], [row.id, "handed back", big.euro]);
    assert.ok(!Object.hasOwn(whole, "body_omitted"));
    // In a response too small for the reason, every long text field goes, not only the body.
    const tight = await h.read("claude1", p, `?ack=false&max_bytes=4096&since_seq=${row.id}`);
    assert.ok(tight.bytes <= 4096, `${tight.bytes} bytes`);
    assert.deepEqual(tight.data.offers, [{ ...whole, body: null, result: null, release_reason: null, body_omitted: true }]);
    const again = await h.read("claude1", p, `?since_seq=${row.id - 1}&limit=1&ack=false`);
    assert.deepEqual(again.data.posts, [whole]);
  });

  test("the response stays within every max_bytes and the head offer is listed even when it exceeds its share", async () => {
    const project_id = "tight";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    // An offer whose shortened form alone is larger than an eighth of the smallest budgets.
    const head = await h.post(p, "any", "x".repeat(5000), { title: "€".repeat(300) });
    // Quotes are the text MCP has to escape most.
    for (let i = 0; i < 40; i++) await h.post(p, "all", '"'.repeat(20 + (i * 7) % 60));
    const all = (await h.read("claude1", p, `?ack=false&since_seq=${head.id}`)).data.posts;
    assert.equal(all.length, 40);
    const shortened = { ...head, body: null, result: null, release_reason: null, body_omitted: true };
    const counts = new Set();
    // Step through more than one post's worth of budgets, so some page is filled to the last few bytes.
    for (let max_bytes = 4096; max_bytes <= 4608; max_bytes += 8) {
      const query = `?ack=false&since_seq=${head.id}&max_bytes=${max_bytes}`;
      const page = await h.read("claude1", p, query);
      assert.equal(page.status, 200, query);
      assert.ok(page.bytes <= max_bytes, `${page.bytes} bytes for ${query}`);
      const { posts } = page.data;
      assert.ok(posts.length >= 2 && page.data.has_more, query);
      assert.deepEqual(posts, all.slice(0, posts.length), query);
      // The page ends only because the next post would not fit.
      const next = Buffer.byteLength(JSON.stringify(all[posts.length]));
      assert.ok(page.bytes + next + 128 > max_bytes, `${page.bytes} bytes, next post ${next}, for ${query}`);
      assert.deepEqual([page.data.offers, page.data.offers_more], [[shortened], 0], query);
      counts.add(posts.length);
      if (max_bytes % 128) continue;
      // An MCP result carries the same data twice, in at most three times the bytes.
      const mcp = await h.mcpRead("claude1", { project_id, ack: false, since_seq: head.id, max_bytes });
      assert.deepEqual(mcp.data, page.data, query);
      assert.ok(mcp.bytes <= 3 * max_bytes + 300, `MCP response of ${mcp.bytes} bytes for ${query}`);
    }
    assert.ok(counts.size > 1);

    // An offer with little text is never shortened: that would add bytes, not save them.
    // Here it is over its share and gets no room from a page whose first post is too large.
    await request("claude1", `${p}/posts/${head.id}/claim`, {});
    const plain = await h.post(p, "any", "x", { title: "€".repeat(300) });
    const whole = (await h.read("claude1", p, "?ack=false&max_bytes=4096")).data;
    assert.deepEqual([ids(whole.posts), whole.has_more], [[head.id], true]);
    assert.deepEqual([whole.offers, whole.offers_more], [[plain], 0]);
  });

  test("200 pending offers are listed as at most 20 bounded entries with a count of the rest", async () => {
    const project_id = "offers";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    const first = await h.post(p, "any", "small task", { title: "task 1", kind: "task" });
    // Leave room for one large body alongside the 20 offer entries at the default budget.
    const body = "a".repeat(12 * 1024);
    for (let i = 2; i <= 200; i++) await h.post(p, "any", body, { title: `task ${i}`, kind: "task" });
    const page = await h.read("claude1", p, "?limit=1");
    assert.equal(page.status, 200);
    assert.ok(page.bytes <= defaultBudget, `${page.bytes} bytes`);
    const { offers, offers_more } = page.data;
    assert.deepEqual(ids(page.data.posts), [1]);
    assert.equal(page.data.has_more, true);
    // The first 20 offers in post ID order, as before. The rest are counted.
    assert.deepEqual(ids(offers), range(1, 20));
    assert.equal(offers_more, 180);
    // An entry that fits is the complete row, exactly as it was listed before.
    assert.deepEqual(offers[0], first);
    const omitted = offers.filter(o => o.body_omitted);
    assert.ok(omitted.length > 0 && omitted.length < 19);
    for (const offer of offers) {
      assert.deepEqual([offer.title, offer.kind, offer.author, offer.rotation, offer.status],
        [`task ${offer.id}`, "task", "codex", 1, "open"]);
      if (!omitted.includes(offer)) {
        assert.equal(offer.body, offer.id === 1 ? "small task" : body);
        assert.ok(!Object.hasOwn(offer, "body_omitted"));
        continue;
      }
      assert.deepEqual([offer.body, offer.result, offer.release_reason, offer.body_omitted], [null, null, null, true]);
      // The documented follow-up read returns the omitted text without acknowledging anything.
      const full = await h.read("claude1", p, `?since_seq=${offer.id - 1}&limit=1&ack=false`);
      assert.deepEqual(ids(full.data.posts), [offer.id]);
      assert.equal(full.data.posts[0].body, body);
      assert.deepEqual(offer, { ...full.data.posts[0], body: null, result: null, release_reason: null, body_omitted: true });
    }
    assert.equal(await h.cursor(p, "claude1"), 1);

    const args = { limit: 1, since_seq: 0, ack: false };
    const rest = await h.read("claude1", p, "?limit=1&since_seq=0&ack=false");
    const mcp = await h.mcpRead("claude1", { project_id, ...args });
    assert.deepEqual(mcp.data, rest.data);
    assert.deepEqual(rest.data.offers, offers);
    assert.ok(mcp.bytes < mebibyte);
    // A smaller response budget leaves less room for offers, but the head of the queue is always listed.
    const tight = await h.read("claude1", p, "?limit=1&since_seq=0&ack=false&max_bytes=4096");
    assert.ok(tight.bytes <= 4096, `${tight.bytes} bytes`);
    assert.ok(tight.data.offers.length >= 1 && tight.data.offers.length < 20);
    assert.equal(tight.data.offers[0].id, 1);
    assert.equal(tight.data.offers.length + tight.data.offers_more, 200);
    // Other readers have no offers here, and admin reads keep their three fields.
    const author = (await h.read("codex", p, "?limit=1&ack=false")).data;
    assert.deepEqual([author.offers, author.offers_more], [[], 0]);
    assert.deepEqual(Object.keys((await h.read("admin", p, "?limit=1")).data), ["posts", "has_more", "last_read_seq"]);
    // Claiming the head of the queue brings the next offer into view.
    await request("claude1", `${p}/posts/1/claim`, {});
    const next = (await h.read("claude1", p, "?limit=1&ack=false")).data;
    assert.deepEqual(ids(next.offers), range(2, 21));
    assert.equal(next.offers_more, 179);
  });

  test("a directed post behind hundreds of maximum-size open-grab posts is delivered before its wake clears", async () => {
    const project_id = "read-loss";
    const p = await h.create(project_id);
    await h.register(p, "claude2");
    for (let i = 0; i < 3; i++) await h.post(p, "any", big.surrogate);
    const directed = await h.post(p, "claude2", "directed work");
    for (let i = 3; i < 360; i++) await h.post(p, "any", big.surrogate);
    assert.ok(await h.woken(project_id, "claude2"));
    let seen = 0;
    let delivered = false;
    // On the unfixed board each of these reads failed with HTTP 500 and still moved
    // the cursor 100 posts further, past the directed post that was never delivered.
    for (let reads = 0; reads < 6 || !delivered; reads++) {
      const page = await h.read("claude2", p, `?max_bytes=${maxBudget}`);
      assert.equal(page.status, 200);
      assert.ok(page.bytes <= maxBudget, `${page.bytes} bytes`);
      const { posts, offers, offers_more } = page.data;
      assert.ok(posts.length >= 1 && page.data.has_more);
      assert.deepEqual(ids(posts), range(seen + 1, seen + posts.length));
      assert.ok(offers.length >= 1 && offers.length <= 20);
      assert.equal(offers.length + offers_more, 360);
      seen += posts.length;
      delivered ||= posts.some(row => row.id === directed.id && row.body === "directed work");
      assert.equal(seen >= directed.id, delivered);
      // The cursor covers exactly what was returned, and the wake stays until the
      // page that carries the directed post has been returned.
      assert.equal(page.data.last_read_seq, seen);
      assert.equal(await h.cursor(p, "claude2"), seen);
      assert.equal(await h.woken(project_id, "claude2"), !delivered);
    }
    assert.ok(seen < 100);
  });

  test("ack_through moves the cursor forward only, never past the newest post, and clears the directed wake", async () => {
    const project_id = "ack-through";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    const preview = (query = "") => h.read("claude1", p, "?ack=false" + query).then(r => r.data);
    // Nothing to acknowledge on an empty board.
    assert.equal((await preview("&ack_through=5")).last_read_seq, 0);
    for (let i = 0; i < 4; i++) await h.post(p, "all");
    const directed = await h.post(p, "claude1");
    // ack=false never moves the cursor, however often it is repeated.
    for (let i = 0; i < 3; i++) assert.deepEqual(ids((await preview()).posts), range(1, 5));
    assert.equal(await h.cursor(p, "claude1"), 0);
    // Only an agent's own cursor moves.
    for (const role of ["admin", "poller"]) {
      assert.equal((await h.read(role, p, "?ack=false&ack_through=5")).data.last_read_seq, 0);
    }
    assert.equal((await h.read("claude2", p, "?ack=false&ack_through=5")).data.last_read_seq, 5);
    assert.equal(await h.cursor(p, "claude1"), 0);

    const two = await preview("&ack_through=2");
    assert.deepEqual([ids(two.posts), two.last_read_seq], [[3, 4, 5], 2]);
    assert.equal(await h.cursor(p, "claude1"), 2);
    const back = await preview("&ack_through=1");
    assert.deepEqual([ids(back.posts), back.last_read_seq], [[3, 4, 5], 2]);
    // The rest of the call follows since_seq as usual.
    assert.deepEqual(ids((await preview("&ack_through=1&since_seq=0&limit=2")).posts), [1, 2]);
    assert.equal(await h.cursor(p, "claude1"), 2);
    const invalid = { error: "invalid_arguments" };
    for (const ack_through of [0, -1, 1.5]) {
      const rest = await h.read("claude1", p, `?ack_through=${ack_through}`);
      assert.deepEqual([rest.status, rest.data], [400, invalid], `ack_through=${ack_through}`);
      const mcp = await h.mcpRead("claude1", { project_id, ack_through });
      assert.deepEqual([mcp.isError, mcp.data], [true, invalid], `ack_through: ${ack_through}`);
    }
    assert.equal((await h.read("claude1", p, "?ack_through=all")).status, 400);
    assert.equal(await h.cursor(p, "claude1"), 2);

    // The directed wake clears exactly when the cursor reaches the directed post.
    await preview(`&ack_through=${directed.id - 1}`);
    assert.ok(await h.woken(project_id, "claude1"));
    // A value beyond the newest post stops at the newest post.
    const far = await preview("&ack_through=999");
    assert.deepEqual([far.posts, far.has_more, far.last_read_seq], [[], false, directed.id]);
    assert.equal(await h.cursor(p, "claude1"), directed.id);
    assert.ok(!await h.woken(project_id, "claude1"));
    const later = await h.post(p, "claude1");
    assert.ok(await h.woken(project_id, "claude1"));
    assert.deepEqual(ids((await preview()).posts), [later.id]);
    // With a default acknowledging read, ack_through applies first and the page is then acknowledged too.
    const both = await h.mcpRead("claude1", { project_id, ack_through: directed.id });
    assert.deepEqual([ids(both.data.posts), both.data.last_read_seq], [[later.id], later.id]);
    assert.ok(!await h.woken(project_id, "claude1"));

    // An archived board records nothing.
    await h.post(p, "all");
    await request("admin", p + "/archive", {});
    const archived = await preview("&ack_through=999");
    assert.deepEqual([ids(archived.posts), archived.last_read_seq], [[later.id + 1], later.id]);
    assert.equal((await h.read("claude1", p, "?ack_through=999")).data.last_read_seq, later.id);
    assert.equal(await h.cursor(p, "claude1"), later.id);
  });

  test("reading with ack=false and confirming with ack_through redelivers an unconfirmed page and no confirmed one", async () => {
    const p = await h.create("at-least-once");
    await h.register(p, "cursor");
    for (let i = 0; i < 7; i++) await h.post(p, "all");
    const next = through => h.read("cursor", p, "?ack=false&limit=3" + (through ? `&ack_through=${through}` : ""))
      .then(r => r.data);
    const { board_notice, ...first } = await next();
    assert.equal(board_notice, boardNotice);
    assert.deepEqual([ids(first.posts), first.has_more, first.last_read_seq], [[1, 2, 3], true, 0]);
    // The client gets the same posts again. The release notice has its own clock.
    assert.deepEqual(await next(), first);
    // Once processed, the next call confirms it and receives the following page.
    const second = await next(3);
    assert.deepEqual([ids(second.posts), second.has_more, second.last_read_seq], [[4, 5, 6], true, 3]);
    assert.equal(await h.cursor(p, "cursor"), 3);
    // Losing the second page repeats it. The confirmed first page does not come back.
    assert.deepEqual(await next(3), second);
    // A client that processed only part of a page confirms only that part.
    const partial = await next(5);
    assert.deepEqual([ids(partial.posts), partial.last_read_seq], [[6, 7], 5]);
    const last = await next(7);
    assert.deepEqual(last, { posts: [], has_more: false, last_read_seq: 7, offers: [], offers_more: 0 });
    assert.equal(await h.cursor(p, "cursor"), 7);
    assert.deepEqual((await h.read("cursor", p)).data, last);
  });

  test("ack_through applies before an acknowledging read and before the gap rule", async () => {
    const p = await h.create("ack-order");
    await h.register(p, "claude2");
    for (let i = 0; i < 9; i++) await h.post(p, "all");
    const read = async query => {
      const { data } = await h.read("claude2", p, query);
      assert.equal(await h.cursor(p, "claude2"), data.last_read_seq, query);
      return [ids(data.posts), data.last_read_seq];
    };
    // A default read continues after the confirmed post and acknowledges its own page.
    assert.deepEqual(await read("?ack_through=2&limit=2"), [[3, 4], 4]);
    // A page that starts at the confirmed post leaves no gap, so it is acknowledged.
    assert.deepEqual(await read("?ack_through=5&since_seq=5&limit=1"), [[6], 6]);
    // A page that starts beyond it leaves a gap: only ack_through is recorded.
    assert.deepEqual(await read("?ack_through=7&since_seq=8"), [[9], 7]);
    assert.deepEqual(await read(""), [[8, 9], 9]);
  });

  test("REST and MCP return the same data for the same arguments and advertise the new fields", async () => {
    const project_id = "same-data";
    const p = await h.create(project_id);
    await h.register(p, "claude1");
    for (let i = 0; i < 12; i++) await h.post(p, i % 3 ? "all" : "any", "y".repeat(700));
    await h.post(p, "any", big.euro);
    assert.equal((await h.mcpRead("claude1", { project_id, ack: false })).data.board_notice, boardNotice);
    for (const args of [
      { ack: false }, { ack: false, max_bytes: 4096 }, { ack: false, max_bytes: maxBudget, limit: 100 },
      { ack: false, limit: 5, since_seq: 3, max_bytes: 8192 }, { ack: false, ack_through: 2, max_bytes: 5000 },
      { ack: false, ack_through: 1, since_seq: 0 },
    ]) {
      const query = "?" + new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)]));
      const rest = await h.read("claude1", p, query);
      const mcp = await h.mcpRead("claude1", { project_id, ...args });
      assert.equal(rest.status, 200, query);
      assert.equal(mcp.isError, false, query);
      assert.deepEqual(mcp.data, rest.data, query);
      assert.deepEqual(Object.keys(rest.data), ["posts", "has_more", "last_read_seq", "offers", "offers_more"]);
      assert.equal(rest.data.offers.length + rest.data.offers_more, 5);
      assert.ok(rest.bytes <= (args.max_bytes ?? defaultBudget), query);
    }
    assert.equal(await h.cursor(p, "claude1"), 2);

    const list = await request("claude1", "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tool = list.result.tools.find(t => t.name === "board_read");
    const { max_bytes, ack_through } = tool.inputSchema.properties;
    assert.deepEqual([max_bytes.type, max_bytes.minimum, max_bytes.maximum], ["integer", 4096, maxBudget]);
    assert.equal(max_bytes.default, defaultBudget);
    assert.match(tool.description, /20480 bytes of JSON by default/);
    assert.deepEqual([ack_through.type, ack_through.exclusiveMinimum], ["integer", 0]);
    assert.deepEqual(tool.inputSchema.required, ["project_id"]);
    for (const word of ["max_bytes", "ack_through", "body_omitted", "offers_more"]) {
      assert.ok(tool.description.includes(word), word);
    }
  });
});

test("a read that fails while its response is assembled leaves the cursor where it was", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/broken-offers-worker.mjs" });
  const h = harness(request);
  const p = await h.create("assembly");
  await h.register(p, "claude1");
  await h.post(p, "claude1", "directed work");
  await h.post(p, "all", "context", { title: "break offers" });
  // The offer lookup throws while the newest post carries the marker title.
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await h.read("claude1", p)).data, { error: "internal_error" });
    assert.equal(await h.cursor(p, "claude1"), 0);
  }
  // Nothing was acknowledged, so the posts and their wake are still due once reads work again.
  await h.post(p, "all", "repaired");
  assert.ok(await h.woken("assembly", "claude1"));
  const page = (await h.read("claude1", p)).data;
  assert.deepEqual([ids(page.posts), page.last_read_seq], [[1, 2, 3], 3]);
  assert.equal(page.board_notice, boardNotice);
  assert.equal(page.posts[0].body, "directed work");
  assert.ok(!await h.woken("assembly", "claude1"));
});

test("ack_through that reaches an archived board directly never advances the cursor", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/direct-worker.mjs" });
  const h = harness(request);
  const p = await h.create("direct-ack");
  const direct = async (action, body, agent = "codex") => {
    const response = await fetch(new URL("/direct/direct-ack/" + action, request.origin), {
      method: "POST", headers: { "content-type": "application/json", "x-agent": agent }, body: JSON.stringify(body),
    });
    assert.ok(response.status === 200 || response.status === 201, action + " " + response.status);
    return response.json();
  };
  await direct("register", { project_id: "direct-ack", harness: "codex", session_id: crypto.randomUUID() });
  for (const body of ["one", "two", "three"]) await direct("post", { project_id: "direct-ack", to: "all", body }, "claude1");
  assert.equal((await direct("read", { project_id: "direct-ack", ack: false, ack_through: 1 })).last_read_seq, 1);
  await request("admin", p + "/archive", {});
  const late = await direct("read", { project_id: "direct-ack", ack_through: 3 });
  assert.deepEqual([ids(late.posts), late.last_read_seq], [[2, 3], 1]);
  assert.equal(await h.cursor(p, "codex"), 1);
});

test("an archived project acknowledges nothing even when its board was never marked archived", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/unmarked-archive-worker.mjs" });
  const h = harness(request);
  const project_id = "unmarked";
  const p = await h.create(project_id);
  await h.register(p, "claude1");
  for (let i = 0; i < 3; i++) await h.post(p, "all");
  assert.equal((await h.read("claude1", p, "?limit=1")).data.last_read_seq, 1);
  await request("admin", p + "/archive", {});
  // Only the registry knows about the archive here, so the tool layer has to hold the cursor.
  for (const args of [{ ack_through: 3 }, { ack: false, ack_through: 2 }, {}]) {
    const rest = await h.read("claude1", p, "?" + new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)])));
    const mcp = await h.mcpRead("claude1", { project_id, ...args });
    for (const { data } of [rest, mcp]) {
      assert.equal(data.board_notice, undefined);
      assert.deepEqual([ids(data.posts), data.last_read_seq], [[2, 3], 1], JSON.stringify(args));
    }
  }
  assert.equal(await h.cursor(p, "claude1"), 1);
  assert.deepEqual(await request("claude1", p + "/posts", { to: "all", body: "late" }, 409), { error: "project_archived" });
});
