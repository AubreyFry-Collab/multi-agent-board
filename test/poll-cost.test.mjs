import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorker } from "./worker.mjs";

const seats = ["claude1", "claude2", "codex", "cursor", "cos"];
const projects = "/api/projects";
const rows = statements => statements.reduce((n, s) => n + s.read, 0);

async function harness(after, { dir, windowSeconds = 3600 } = {}) {
  const request = await localWorker(after, {}, "zone-a", { entry: "test/metered-worker.mjs", dir, windowSeconds });
  async function call(op, input) {
    const response = await fetch(new URL("/metered/" + op, request.origin), { method: "POST", body: JSON.stringify(input) });
    assert.equal(response.status, 200, op);
    return response.json();
  }

  async function create(id, count) {
    await request("admin", projects, { project_id: id }, 201);
    for (const seat of seats) {
      await request(seat, projects + "/" + id + "/agents", {
        harness: seat.startsWith("claude") ? "claude" : seat,
        session_id: seat === "codex" ? crypto.randomUUID() : "session_" + seat, status: "idle",
      });
    }
    assert.equal(await call("seed", { id, count }), count);
    return projects + "/" + id;
  }

  async function measure(ids, action, { cold = false, explain = false } = {}) {
    // A drain would instantiate the objects, hiding all constructor costs on restart.
    if (!cold) {
      await call("settle", { ids });
      await call("drain", { ids });
    }
    const data = await action();
    // After a restart, settle would first look up the board's address, which counts as a row.
    if (!cold) await call("settle", { ids });
    const { registry, boards } = await call("drain", { ids, explain });
    const statements = [...registry, ...Object.values(boards).flat()];
    const written = statements.reduce((n, s) => n + s.written, 0);
    return { data, registry, boards, read: rows(statements), written };
  }

  async function poll(ids, options) {
    // What it costs if every board has to be asked.
    const result = await measure(ids, () => call("poll", { ask: true }), options);
    assert.deepEqual(result.data.failed_projects, []);
    assert.equal(result.data.polled_projects, options?.active ?? ids.length);
    if (!options?.cold) assert.equal(result.written, 0, "polling must be read-only");
    return result;
  }

  return { request, call, create, measure, poll };
}

function assertIdle({ data, read }) {
  assert.deepEqual([data.targeted, data.open_grab_offers, data.escalations], [[], [], []]);
  assert.ok(read <= 25, `idle poll read ${read} rows`);
}

test("idle polling and empty agent reads stay flat through 10,000 posts and a Worker restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "board-poll-"));
  let stop;
  const start = () => harness(fn => { stop = fn; }, { dir });
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const { request, call, create, measure, poll } = await start();
  const id = "cost";
  const p = await create(id, 100);

  async function sample(size) {
    const idle = await poll([id]);
    assertIdle(idle);
    // The project, and once more after the board's answer, because something may have changed meanwhile.
    assert.equal(rows(idle.registry), 2);
    // From the second read on, the Worker knows where the board is and asks the registry for nothing.
    await request("claude1", p + "/posts");
    const read = await measure([id], () => request("claude1", p + "/posts"));
    assert.deepEqual(read.registry, []);
    assert.deepEqual(read.data, { posts: [], has_more: false, last_read_seq: size, offers: [], offers_more: 0 });
    assert.equal(read.written, 0);
    // One more indexed settings lookup checks the release notice for this seat.
    assert.ok(read.read <= 4, `empty board_read read ${read.read} rows`);

    // Going busy -> idle still visits the finished grabs to schedule new slots.
    // Bound that separate write path to one read per grab plus fixed overhead.
    const heartbeat = status => request("claude1", p + "/agents/heartbeat", { status });
    assert.equal((await heartbeat("busy")).status, "busy");
    const wake = await measure([id], () => heartbeat("idle"));
    assert.equal(wake.data.status, "idle");
    // The agent, the count of changes, and the report in the registry. The report also has the answer to the poll.
    assert.equal(wake.written, 3);
    assert.ok(wake.read <= size / 10 + 75, `heartbeat read ${wake.read} rows`);
    t.diagnostic(`${size} posts: poll ${idle.read}, board_read ${read.read}, heartbeat to idle ${wake.read}`);
    return { idle: idle.read, read: read.read, heartbeat: wake.read };
  }

  const small = await sample(100);
  assert.equal(await call("seed", { id, count: 900 }), 1000);
  const medium = await sample(1000);
  assert.equal(await call("seed", { id, count: 9000 }), 10000);
  const large = await sample(10000);
  assert.equal(large.idle, small.idle);
  assert.equal(large.read, small.read);
  assert.ok(large.heartbeat - medium.heartbeat <= 900, "at most one extra row per finished grab");

  await stop();
  const restarted = await start();
  const cold = await restarted.poll([id], { cold: true });
  assertIdle(cold);
  // Miniflare records each object name once on startup. Allow only those runtime writes on the cold poll.
  const statements = [...cold.registry, ...cold.boards[id]];
  const metadata = statements.filter(s => s.sql === "INSERT OR REPLACE INTO __miniflare_do_name (id, name) VALUES (1, ?)");
  assert.equal(cold.written, metadata.reduce((n, s) => n + s.written, 0));
  assert.equal(cold.read - rows(metadata), large.idle);
  assert.ok(cold.registry.some(s => s.sql.includes("CREATE TABLE IF NOT EXISTS projects")));
  assert.ok(cold.boards[id].some(s => s.sql.includes("PRAGMA table_info(posts)")));
  assert.equal((await restarted.request("claude1", p + "/posts")).last_read_seq, 10000);
  t.diagnostic(`first poll after restart: ${cold.read} including ${rows(metadata)} for Miniflare`);
});

test("the poll uses bounded index searches for both statuses, newest directed posts and offer slots", async t => {
  const { request, create, poll } = await harness(fn => t.after(fn));
  const p = await create("plan", 1000);
  await request("codex", p + "/posts", { to: "any", body: "open" }, 201);
  await request("codex", p + "/posts", { to: "cursor", body: "unread" }, 201);
  const { boards } = await poll(["plan"], { explain: true });
  function check(pattern, budget, search) {
    const matches = boards.plan.filter(s => s.sql.includes(pattern));
    assert.ok(matches.length, `no recorded statement matched ${pattern}`);
    assert.ok(rows(matches) <= budget, `${pattern} read ${rows(matches)} rows`);
    for (const { plan } of matches) assert.match(plan.join("\n"), search, pattern);
  }
  check("status = 'open'", 3, /SEARCH posts USING INDEX by_status \(to=\? AND status=\?\)/);
  check("status = 'claimed' AND lease_expires_at <= ?", 3, /SEARCH posts USING INDEX by_status .*lease_expires_at<\?/);
  check("MIN(lease_expires_at)", 1, /SEARCH posts USING COVERING INDEX by_status .*lease_expires_at>\?/);
  // Newest post, oldest quiet one and cursor for each seat, however many posts there are.
  check("MAX(p.id)", 4 * seats.length + 1, /SEARCH p USING COVERING INDEX by_wake \(to=\? AND wake=\? AND id>\?\)/);
  check("FROM offers", 4, /SEARCH offers USING INDEX .*post_id/);
});

test("quiet posts and announcements that everyone has read cost a poll nothing, however many there are", async t => {
  const { request, call, create, measure, poll } = await harness(fn => t.after(fn));
  const p = await create("quiet", 1000);
  const { read: idle } = await poll(["quiet"]);
  let n = 0;
  const post = (from, to, wake) => request(from, p + "/posts", { to, wake, body: "text " + n++ }, 201);
  const readAll = async () => {
    for (const seat of seats) while ((await request(seat, p + "/posts")).has_more);
  };

  for (let i = 0; i < 120; i++) await post("claude1", "codex", false);
  // Somebody has unread posts, so each seat costs one lookup of its oldest quiet post. The number of them doesn't matter.
  const waiting = await poll(["quiet"]);
  assert.deepEqual(waiting.data.targeted, []);
  assert.ok(waiting.read <= idle + seats.length + 1, `with quiet posts waiting, a poll read ${waiting.read} rows`);
  await call("elapse", { id: "quiet", ms: 15 * 60_000 });
  const due = await poll(["quiet"]);
  assert.deepEqual(due.data.targeted.map(w => [w.agent_id, w.max_post_seq]), [["codex", 1001]]);
  assert.ok(due.read <= waiting.read + 2 * seats.length, `with a quiet post that wakes, a poll read ${due.read} rows`);
  // The author's last post is looked for in a fixed number of posts, however many others have posted.
  const send = await measure(["quiet"], () => post("cursor", "codex", false));
  assert.ok(send.read <= 100, `a post read ${send.read} rows`);
  // The post with its three indexes and the sequence, then the author, the count of changes and the report.
  assert.equal(send.written, 8);

  await readAll();
  const announced = [];
  for (let i = 0; i < 20; i++) {
    await post("claude1", "all", true);
    const { data, read } = await poll(["quiet"]);
    assert.deepEqual(data.targeted.map(w => w.agent_id), ["claude2", "codex", "cos", "cursor"]);
    announced.push(read);
  }
  // Unread announcements of its own are all that an agent's wake has to look past.
  assert.equal(announced.at(-1) - announced[0], 19);
  await readAll();
  assert.equal((await poll(["quiet"])).read, idle + 1);
  t.diagnostic(`idle ${idle}, 120 quiet posts waiting ${waiting.read}, one of them due ${due.read}, first announcement ${announced[0]}, all read ${idle + 1}, a post ${send.read}`);
});

test("busy polling excludes a live claim and restores the offer in post order when its lease lapses", async t => {
  const { request, create, call, poll } = await harness(fn => t.after(fn));
  const p = await create("busy", 10000);
  let n = 0;
  const post = (to, author = "codex") => request(author, p + "/posts", { to, body: "work " + n++ }, 201);
  const open = [];
  for (let i = 0; i < 5; i++) open.push((await post("any")).id);
  for (const to of ["claude1", "cursor", "cos"]) await post(to);
  const held = await post("any", "claude1");
  await request("claude2", `${p}/posts/${held.id}/claim`, { lease_seconds: 600 });
  const busy = await poll(["busy"]);
  assert.deepEqual(busy.data.targeted.map(w => w.agent_id), ["claude1", "cos", "cursor"]);
  assert.deepEqual(busy.data.open_grab_offers.map(w => w.post_id), open);
  assert.deepEqual(busy.data.escalations, []);
  assert.ok(busy.read <= 60, `busy poll read ${busy.read} rows`);

  const later = await post("any");
  await call("elapse", { id: "busy", ms: 601000 });
  const lapsed = await poll(["busy"]);
  const offers = lapsed.data.open_grab_offers;
  assert.deepEqual(offers.map(w => w.post_id), [...open, held.id, later.id]);
  assert.equal(offers[5].agent_id, "codex");
  assert.equal(offers[5].rotation, held.rotation + 1);
  assert.ok(lapsed.read <= busy.read + 10);
  t.diagnostic(`busy poll: ${busy.read}, after lease expiry and one later post: ${lapsed.read}`);
});

test("each additional open grab with three slots costs four reads in a run and at most five across gaps", async t => {
  const { request, create, call, poll } = await harness(fn => t.after(fn));
  const p = await create("slope", 1000);
  let n = 0;
  const post = () => request("codex", p + "/posts", { to: "any", body: "work " + n++ }, 201);
  async function cost(count, escalated = 0) {
    const { data, read } = await poll(["slope"]);
    assert.equal(data.open_grab_offers.length, count - escalated);
    assert.equal(data.escalations.length, escalated);
    t.diagnostic(`${count} open (${escalated} escalated): ${read}`);
    return read;
  }
  await post();
  const one = await cost(1);
  for (let i = 0; i < 24; i++) await post();
  const run = await cost(25);
  assert.equal((run - one) / 24, 4);
  await call("elapse", { id: "slope", ms: 4 * 3600_000 });
  assert.equal(await cost(25, 25), run, "lingering posts still have three stored slots after escalation");

  // Live leases between candidates must not turn the slot lookup into a scan.
  for (let i = 0; i < 10; i++) {
    const held = await post();
    await request("claude1", `${p}/posts/${held.id}/claim`, { lease_seconds: 3600 });
    await post();
  }
  const sparse = await cost(35, 25);
  assert.equal((sparse - run) / 10, 5);
});

test("each active board adds one bounded poll and an archived project costs only its registry row", async t => {
  const { request, create, poll } = await harness(fn => t.after(fn));
  await create("first", 100);
  const first = await poll(["first"]);
  assertIdle(first);
  await create("second", 10000);
  const two = await poll(["first", "second"]);
  assert.equal(rows(two.registry), 4);
  assert.equal(rows(two.boards.first), rows(first.boards.first));
  assert.equal(rows(two.boards.second), rows(first.boards.first));
  const p = await create("archived", 1000);
  await request("codex", p + "/posts", { to: "any", body: "archived work" }, 201);
  await request("admin", p + "/archive", {});
  const three = await poll(["first", "second", "archived"], { active: 2 });
  assert.deepEqual(three.data, two.data);
  assert.deepEqual(three.boards.archived, []);
  assert.equal(rows(three.registry), 5);
  assert.equal(three.read, two.read + 1);
  t.diagnostic(`two active: ${two.read}, plus archived: ${three.read}`);
});

test("a poll that answers with what the zone has kept reads one row for each project and asks no board", async t => {
  const { request, create, call, measure } = await harness(fn => t.after(fn));
  const ids = ["small", "large", "busy"];
  for (const [id, count] of [["small", 100], ["large", 10000], ["busy", 1000]]) await create(id, count);
  for (let i = 0; i < 20; i++) await request("codex", projects + "/busy/posts", { to: "any", body: "work " + i }, 201);
  await request("codex", projects + "/busy/posts", { to: "claude1", body: "work" }, 201);
  const asked = await measure(ids, () => call("poll", { ask: true }));
  const kept = await measure(ids, () => call("poll", {}));
  assert.deepEqual(kept.data, asked.data);
  assert.deepEqual([kept.data.open_grab_offers.length, kept.data.targeted.length], [20, 1]);
  assert.deepEqual([kept.read, kept.written, Object.values(kept.boards).flat()], [3, 0, []]);
  t.diagnostic(`three projects: ${asked.read} rows if every board is asked, ${kept.read} if none is`);
});

test("injected overlapping slots prefer the earliest start, then the earliest end, regardless of agent order", async t => {
  const { request, create, call, poll } = await harness(fn => t.after(fn));
  const p = await create("slots", 100);
  async function inject(slots) {
    const { id } = await request("codex", p + "/posts", { to: "any", body: "overlap " + slots }, 201);
    await call("slots", { id: "slots", post: id, slots });
    return id;
  }
  // Both insertion and primary-key order put claude1 first in each pair.
  const byStart = await inject([["claude1", -60000, 60000], ["claude2", -120000, 120000]]);
  const byEnd = await inject([["claude1", -60000, 120000], ["cursor", -60000, 60000]]);
  const { data } = await poll(["slots"]);
  assert.deepEqual(data.open_grab_offers.map(w => [w.post_id, w.agent_id]), [[byStart, "claude2"], [byEnd, "cursor"]]);
  assert.deepEqual((await request("cursor", p + "/posts")).offers.map(o => o.id), [byEnd]);
});

test("poll feeds and all offers match the original queries after every step of three random histories", async t => {
  const { call } = await harness(fn => t.after(fn), { windowSeconds: 60 });
  for (const seed of [1, 2, 3]) {
    const result = await call("replay", { id: "random-" + seed, seed, seats });
    if (result.actual) assert.deepEqual(result.actual, result.expected, `seed ${seed} step ${result.step}`);
    assert.equal(result.steps, 400);
    for (const kind of ["targeted", "open_grab_offers", "escalations", "kept"]) {
      assert.ok(result[kind] > 50, `seed ${seed} only reached ${kind} on ${result[kind]} steps`);
    }
    t.diagnostic(`seed ${seed}: ${result.quiet} wakes by a quiet post`);
    assert.ok(result.quiet > 5, `seed ${seed} only reached ${result.quiet} wakes by a quiet post`);
  }
});
