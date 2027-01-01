import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { version } from "../src/releases.ts";
import { localWorker } from "./worker.mjs";

// The zone keeps what each board last said to the poll, and answers with that (keep). With ask, a poll asks every
// board, as if nothing was kept. Only these tests can do that, so that they can look at what happens meanwhile.
const ask = true, keep = false;
const lists = ["targeted", "open_grab_offers", "escalations"];
const start0 = 2e12, second = 1000, minute = 60 * second;
const sessions = { claude1: "session_one", claude2: "session_two", codex: randomUUID(), cursor: "bc-" + randomUUID() };

async function start(t) {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/wakes-worker.mjs", windowSeconds: 90 });
  async function control(board, method, ...args) {
    const response = await fetch(new URL("/control", request.origin), {
      method: "POST", body: JSON.stringify({ board, method, args }), signal: AbortSignal.timeout(20_000),
    });
    assert.equal(response.status, 200, method);
    return response.json();
  }
  const zone = (method, ...args) => control(null, method, ...args);
  let now = start0, texts = 0;
  const clock = to => zone("clock", now = to);
  await clock(now);

  // Every answer has to be what the boards say themselves at that moment.
  async function poll(mode, asked) {
    const seen = await zone("both", mode);
    for (const list of lists) assert.deepEqual(seen.poll[list], seen.truth.flatMap(board => board[list]), list);
    assert.deepEqual([seen.poll.failed_projects, seen.poll.polled_projects], [[], seen.truth.length]);
    if (asked !== undefined) assert.equal(seen.asked, asked, "boards asked");
    return seen;
  }

  async function create(id, agents = ["claude1", "codex"]) {
    const path = "/api/projects/" + id;
    await request("admin", "/api/projects", { project_id: id }, 201);
    const settle = () => control(id, "settle");
    const project = {
      board: (method, ...args) => control(id, method, ...args),
      settle,
      join: (agent, session_id = sessions[agent]) => request(agent, path + "/agents",
        { harness: agent.replace(/\d/, ""), session_id, status: "idle", replace: true }),
      post: (from, to, more) => request(from, path + "/posts", { to, title: "a secret title", body: "a secret text " + texts++, ...more }, 201),
      read: agent => request(agent, path + "/posts"),
      beat: (agent, status) => request(agent, path + "/agents/heartbeat", { status }),
      act: (agent, post, action, input = {}) => request(agent, `${path}/posts/${post}/${action}`, input),
      row: async () => (await zone("rows")).find(row => row.project_id === id),
      // What the zone has noted about this project.
      check: async () => (await request("cos", "/api/overview")).projects.find(p => p.project_id === id).wakes_check,
      archive: () => request("admin", path + "/archive", {}),
      remove: () => request("admin", `${path}?confirm=${id}`, undefined, 200, "DELETE"),
    };
    for (const agent of agents) await project.join(agent);
    await settle();
    return project;
  }
  return { request, zone, control, clock, poll, create, tick: ms => clock(now + ms), now: () => now };
}

// What an answer says, short enough to read in a test.
const wakes = answer => lists.flatMap(list => answer[list].map(w =>
  [w.kind, w.agent_id, w.max_post_seq, w.rotation].filter(value => value !== undefined).join(" ")));
const never = { count: 0, worst_ms: 0 };
async function until(what, condition) {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await sleep(25);
  }
  assert.fail("never happened: " + what);
}

describe("the wakes that a zone keeps", { concurrency: 3 }, () => {
  test("the poller gets what the zone has kept, and no board is asked", async t => {
    const { request, create, zone } = await start(t);
    const [one, two] = [await create("one"), await create("two")];
    for (const project of [one, two]) {
      await project.post("claude1", "codex");
      await project.settle();
      await project.board("count");
    }
    const answer = await request("poller", "/api/poll");
    assert.deepEqual([await one.board("count"), await two.board("count")], [0, 0]);
    // The boards themselves say the same.
    assert.deepEqual(answer, { trust_zone: "zone-a", ...await zone("poll", ask) });
    assert.deepEqual(wakes(answer), ["targeted codex 1", "targeted codex 1"]);
  });

  test("every kind of change reaches the zone by itself, so it answers without asking a board", async t => {
    const { create, poll, tick, request } = await start(t);
    const other = await create("other");
    await other.post("claude1", "codex");
    await other.settle();
    const q = await create("q");
    let task, claim;
    const seen = [];
    for (const [what, change, news = true] of [
      ["a post to one agent", () => q.post("claude1", "codex")],
      // A fresh one. What it does after 15 minutes is a test of its own.
      ["a quiet post", () => q.post("claude1", "codex", { wake: false }), false],
      ["news for all", () => q.post("codex", "all"), false],
      ["an announcement that wakes", () => q.post("codex", "all", { wake: true })],
      // The server decides by the status and its time if it wakes a working Codex, so it needs each of them.
      ["busy", () => q.beat("codex", "busy")],
      ["busy again", () => q.beat("codex", "busy")],
      ["a heartbeat without a status", () => q.beat("codex")],
      ["the same registration again", () => q.join("codex")],
      ["a post to cos", () => q.post("claude1", "cos")],
      ["cos joins", () => q.join("cos")],
      ["a heartbeat of cos", () => q.beat("cos", "idle")],
      ["a read", () => q.read("codex")],
      ["idle", () => q.beat("codex", "idle"), false],
      ["an open task", async () => { task = (await q.post("claude1", "any")).id; }],
      // It hasn't read the announcement from before yet.
      ["another agent", () => q.join("cursor")],
      ["a claim", async () => { claim = await q.act("codex", task, "claim", { lease_seconds: 30 }); }],
      ["a longer claim", () => q.act("codex", task, "claim", { lease_seconds: 600 }), false],
      ["a release", () => q.act("codex", task, "release", { claim_epoch: claim.claim_epoch })],
      ["a new session", () => q.join("cursor", "bc-" + randomUUID())],
      ["a claim by the other agent", async () => { claim = await q.act("cursor", task, "claim", { lease_seconds: 600 }); }],
      ["a forced release", () => request("admin", `/api/projects/q/posts/${task}/force-release`, {})],
      ["one more claim", async () => { claim = await q.act("codex", task, "claim", { lease_seconds: 600 }); }],
      ["the end of the task", () => q.act("codex", task, "complete", { claim_epoch: claim.claim_epoch }), false],
    ]) {
      await tick(second);
      await change();
      await q.settle();
      const { poll: answer } = await poll(keep, 0);
      const text = JSON.stringify(answer);
      assert.equal(text !== seen.at(-1), news, what);
      seen.push(text);
    }
    assert.equal((await q.row()).wakes_check, null);
  });

  test("a board is asked exactly at the moment that it has announced, and after a minute", async t => {
    const { create, poll, clock, now } = await start(t);
    const q = await create("q", ["claude1", "codex", "cursor"]);
    const at = async (time, expected) => {
      // The regular question can be due here. After it, only the moment itself is a reason to ask.
      await clock(time - 1);
      await poll(keep);
      await clock(time);
      assert.deepEqual(wakes((await poll(keep, 1)).poll), expected);
      await poll(keep, 0);
    };
    // An offer moves on to the next agent, and then to cos.
    const { id } = await q.post("claude1", "any");
    await q.settle();
    const first = now();
    const [holder] = (await poll(keep, 0)).poll.open_grab_offers;
    const next = holder.agent_id === "codex" ? "cursor" : "codex";
    await at(first + 90 * second, [`open_grab_offer ${next} ${id} 1`]);
    await at(first + 180 * second, [`escalation cos ${id} 1`]);
    // Nothing more is announced, so the next question is the regular one.
    assert.equal((await q.row()).wakes.changes_at, null);
    await clock(first + 240 * second - 1);
    await poll(keep, 0);
    await clock(first + 240 * second);
    assert.deepEqual(wakes((await poll(keep, 1)).poll), [`escalation cos ${id} 1`]);

    // A claim runs out, and nobody does anything about it.
    await q.act("codex", id, "claim", { lease_seconds: 30 });
    await q.settle();
    const lapse = now() + 30 * second;
    await clock(lapse - 1);
    assert.deepEqual(wakes((await poll(keep, 0)).poll), []);
    await clock(lapse);
    assert.match(wakes((await poll(keep, 1)).poll).join(), new RegExp(`^open_grab_offer \\w+ ${id} 2$`));

    // A renewed claim holds beyond its first end.
    await q.act("codex", id, "claim", { lease_seconds: 30 });
    await clock(now() + 20 * second);
    await q.act("codex", id, "claim", { lease_seconds: 60 });
    await q.settle();
    const renewed = now();
    await clock(renewed + 10 * second);
    assert.deepEqual(wakes((await poll(keep, 0)).poll), []);

    // An offer and a claim that end at the same moment: one question finds both.
    await clock(renewed + 30 * second);
    await q.act("codex", id, "claim", { lease_seconds: 90 });
    const other = await q.post("claude1", "any");
    await q.settle();
    const both = now() + 90 * second;
    const before = wakes((await poll(keep, 0)).poll);
    assert.equal(before.length, 1);
    await clock(both - 1);
    await poll(keep, 1);
    await clock(both);
    const after = wakes((await poll(keep, 1)).poll);
    assert.deepEqual([after.length, after.some(w => w.includes(` ${id} 3`)), after.some(w => w.includes(` ${other.id} 1`)), after.includes(before[0])], [2, true, true, false]);
  });

  // The random test can't find this: it never holds up one single report on purpose.
  test("a quiet post wakes its agent exactly after 15 minutes, and the zone knows that in advance", async t => {
    const { create, poll, clock, now } = await start(t);
    const q = await create("q", ["claude1", "claude2", "codex"]);
    const { id } = await q.post("claude1", "codex", { wake: false });
    const first = now() + 15 * minute;
    await clock(now() + 4 * minute);
    await q.post("claude1", "codex", { wake: false });
    await q.post("claude1", "claude2", { wake: false });
    await q.settle();
    assert.equal((await q.row()).wakes.changes_at, first);
    await clock(first - 1);
    // Only the regular question is due.
    assert.deepEqual(wakes((await poll(keep, 1)).poll), []);
    await clock(first);
    assert.deepEqual(wakes((await poll(keep, 1)).poll), [`targeted codex ${id}`]);
    // The next quiet post to codex changes nothing anymore. The one to claude2 is the next moment.
    const { changes_at } = (await q.row()).wakes;
    assert.equal(changes_at, first + 4 * minute);
    await clock(changes_at - 1);
    assert.deepEqual(wakes((await poll(keep, 1)).poll), [`targeted codex ${id}`]);
    await clock(changes_at);
    assert.deepEqual(wakes((await poll(keep, 1)).poll), ["targeted claude2 3", `targeted codex ${id}`]);
    assert.equal((await q.row()).wakes.changes_at, null);
    // If something else wakes the agent anyway, a quiet post is no moment.
    await q.read("codex");
    await q.read("claude2");
    await q.post("claude1", "codex", { wake: false });
    await q.post("claude1", "codex");
    await q.settle();
    assert.equal((await q.row()).wakes.changes_at, null);
    await poll(keep, 0);
  });

  for (const kind of ["a read", "a release"]) {
    test(`a late report can't bring back what ${kind} has ended`, async t => {
      const { zone, create, poll, tick } = await start(t);
      const q = await create("q");
      let claim;
      if (kind === "a release") {
        const { id } = await q.post("claude1", "any");
        claim = await q.act("codex", id, "claim");
        await q.settle();
      }
      const { overview_revision: known } = await q.row();
      await zone("hold");
      await tick(second);
      await q.post("claude1", "codex");
      await tick(second);
      if (claim) await q.act("codex", 1, "release", { claim_epoch: claim.claim_epoch });
      else await q.read("codex");
      // The board answers a question itself, while the report about the post is still on its way.
      const { poll: right } = await poll(ask, 1);
      const where = async () => { const { overview_revision, wakes } = await q.row(); return [overview_revision - known, wakes.revision - known]; };
      assert.deepEqual(await where(), [0, 2]);
      await zone("deliver");
      assert.deepEqual(await where(), [1, 2]);
      assert.deepEqual((await poll(keep, 0)).poll, right);
      // The same after a report in the old form and a restart of the board.
      await zone("oldVersion", true);
      await zone("report", (await q.row()).board_name, { revision: known + 1, newest: 1 }, {});
      await zone("oldVersion", false);
      await q.board("restart");
      assert.deepEqual((await poll(keep, 0)).poll, right);
      await zone("letGo");
      await q.beat("claude1", "busy");
      await q.settle();
      assert.deepEqual(await where(), [3, 3]);
      await poll(keep, 0);
      // The same change reported once more, for example after a timeout, only renews the answer.
      const { wakes: said, checked_at, ...rest } = await q.row();
      assert.equal(checked_at, said.at);
      await tick(second);
      await zone("report", rest.board_name, { revision: rest.overview_revision, newest: 0 }, {}, { ...said, at: said.at + 1 });
      assert.deepEqual(await q.row(), { ...rest, wakes: { ...said, at: said.at + 1 }, checked_at: said.at + 1 });
    });
  }

  test("a late answer of a board can't bring back what is over either", async t => {
    const { zone, create, poll, tick } = await start(t);
    const q = await create("q");
    await zone("hold");
    await q.post("claude1", "codex");
    await q.board("be", "after");
    // The poller and its health check can ask at the same time. The first answer still has the wake.
    const first = zone("poll", ask);
    await until("the first answer is on its way", () => q.board("isWaiting"));
    await tick(second);
    await q.read("codex");
    await poll(ask, 1);
    await q.board("goOn");
    assert.deepEqual(wakes(await first), ["targeted codex 1"]);
    assert.deepEqual(wakes((await poll(keep, 0)).poll), []);
  });

  test("the counter counts only what the zone really missed or had wrong", async t => {
    const { create, poll, tick, zone, now, clock } = await start(t);
    const q = await create("q", ["claude1", "codex", "cursor"]);
    const none = { missed: 0, different: 0, last_at: null };
    const counts = async () => { const { checked_at, ...rest } = await q.check(); return rest; };
    // Always at the regular question. gate is where it waits while something else happens: before or after the board looks.
    const regular = async (gate, change) => {
      await clock((await q.row()).checked_at + minute);
      if (gate) await q.board("be", gate);
      const answer = zone("poll", keep);
      if (gate) {
        await until("the question waits", () => q.board("isWaiting"));
        await change();
        await q.board("goOn");
      }
      await answer;
      assert.equal(await q.board("count"), 1);
    };
    await q.board("count");
    await regular();
    assert.deepEqual(await q.check(), { checked_at: now(), ...none });

    // Nothing of this is a mistake. The hourly report, which the question itself causes:
    await tick(61 * minute);
    await poll(keep, 1);
    await q.settle();
    await regular();
    // A change while the board is asked, with a report that comes in before the answer, and with one that comes later:
    await regular("before", async () => { await q.post("claude1", "codex"); await q.settle(); await tick(second); });
    await zone("hold");
    await regular("before", async () => {
      await q.post("claude1", "codex");
      await until("the report is on its way", async () => (await zone("waiting")).length === 1);
    });
    await zone("letGo");
    await q.settle();
    // An answer that a report has overtaken:
    await regular("after", async () => { await q.read("codex"); await q.settle(); });
    // A moment that comes while the board is asked. The offer moves on to the next agent:
    const { id: open } = await q.post("claude1", "any");
    await q.settle();
    const moment = (await q.row()).wakes.changes_at;
    assert.equal(moment, now() + 90 * second);
    await clock(moment - 1);
    await q.board("be", "before");
    const answer = zone("poll", keep);
    await until("the question waits", () => q.board("isWaiting"));
    await clock(moment);
    await q.board("goOn");
    await answer;
    assert.equal(await q.board("count"), 1);
    // Two polls at once around such a moment, and the older answer comes last:
    const next = (await q.row()).wakes.changes_at;
    assert.equal(next, moment + 90 * second);
    await clock(next - 1);
    await q.board("be", "after");
    const older = zone("poll", keep);
    await until("the older answer is on its way", () => q.board("isWaiting"));
    await clock(next);
    await zone("poll", keep);
    await q.board("goOn");
    await older;
    assert.equal(await q.board("count"), 2);
    assert.deepEqual(await counts(), none);

    // Without an open task, no moment gets in the way of the regular question.
    const { claim_epoch } = await q.act("codex", open, "claim");
    await q.act("codex", open, "complete", { claim_epoch });
    await q.settle();

    // A lost report, and a change that nobody reports. Both only count once, because the answer corrects the zone.
    await zone("lose", 1);
    await q.beat("cursor", "idle");
    await q.settle();
    await regular();
    assert.deepEqual(await counts(), { missed: 1, different: 0, last_at: now() });
    await q.settle();
    await q.board("exec", "UPDATE agents SET status = 'offline' WHERE agent_id = 'cursor'");
    await q.post("claude1", "cursor");
    await q.settle();
    await q.board("exec", "UPDATE agents SET status = 'idle' WHERE agent_id = 'cursor'");
    await regular();
    const last_at = now();
    await regular();
    assert.deepEqual(await counts(), { missed: 1, different: 1, last_at });

    // A wrong moment alone is a mistake, too, because an offer or a claim would then end too late.
    const { id } = await q.post("claude1", "any");
    const claim = await q.act("codex", id, "claim", { lease_seconds: 3600 });
    await q.settle();
    await q.board("exec", `UPDATE tasks SET lease_expires_at = lease_expires_at - 5000 WHERE id = ${id}`);
    await regular();
    assert.deepEqual(await counts(), { missed: 1, different: 2, last_at: now() });

    // The zone can also ask because an announced moment has come. What it finds then counts just the same.
    await q.act("codex", id, "complete", { claim_epoch: claim.claim_epoch });
    const { id: short } = await q.post("claude1", "any");
    await q.act("codex", short, "claim", { lease_seconds: 30 });
    await q.settle();
    const end = (await q.row()).wakes.changes_at;
    assert.equal(end, now() + 30 * second);
    await tick(second);
    await zone("lose", 1);
    await q.beat("cursor", "idle");
    await q.settle();
    await clock(end);
    await poll(keep, 1);
    assert.deepEqual(await counts(), { missed: 2, different: 2, last_at: now() });

    // The board thinks that its report has arrived, but the zone doesn't have it. The board can't know that.
    await q.settle();
    await zone("swallow", 1);
    await q.beat("cursor", "busy");
    await q.settle();
    await q.board("count");
    await regular();
    assert.deepEqual(await counts(), { missed: 2, different: 3, last_at: now() });

    // The poller and its health check can ask at the same time. The board says it only once, and the later answer doesn't
    // hide it. The same if the repair is faster than the answer.
    await q.settle();
    for (const [n, second_poll] of [[3, true], [4, false]]) {
      await clock((await q.row()).checked_at + second);
      await zone("lose", 1);
      await q.beat("cursor", "idle");
      await q.settle();
      await clock((await q.row()).checked_at + minute);
      if (second_poll) await zone("hold");
      await q.board("be", "after");
      const first = zone("poll", keep);
      await until("the first answer is on its way", () => q.board("isWaiting"));
      if (second_poll) {
        await tick(1);
        await zone("poll", keep);
      } else await q.settle();
      await q.board("goOn");
      await first;
      assert.deepEqual(await counts(), { missed: n, different: 3, last_at: now() });
      if (second_poll) await zone("letGo");
      await q.settle();
      assert.equal(await q.board("count"), second_poll ? 2 : 1);
      await regular();
      assert.equal((await counts()).missed, n);
    }

    // After a restart, a board can't know if its report is still on its way. So that counts, although nothing is lost.
    await clock((await q.row()).checked_at + minute - second);
    await zone("hold");
    await q.beat("cursor", "idle");
    await until("the report is on its way", async () => (await zone("waiting")).length === 1);
    await q.board("restart");
    await tick(second);
    await poll(keep, 1);
    await zone("letGo");
    assert.equal((await counts()).missed, 5);
  });

  test("the counter goes on with what an older Worker has stored, and keeps what that one needs", async t => {
    const { create, poll, zone, clock, now } = await start(t);
    const q = await create("q");
    // From a Worker of December 30, 2026, which compared every poll.
    const old = { since: 1, from_revision: 2, asked: { unknown: 1, time: 10, check: 99 }, late: { count: 1, worst_ms: 13 },
      time: { count: 0, worst_ms: 0 }, missed: 2, different: 1, cases: [{ what: "missed", at: 5 }] };
    await zone("exec", `UPDATE projects SET wakes_check = '${JSON.stringify(old)}'`);
    const counts = async () => { const { checked_at, ...rest } = await q.check(); return rest; };
    // It noted the time with its cases.
    assert.deepEqual(await counts(), { missed: 2, different: 1, last_at: 5 });
    const lose = async () => {
      await zone("lose", 1);
      await q.beat("codex", "idle");
      await q.settle();
      await clock((await q.row()).checked_at + minute);
      await poll(keep, 1);
      await q.settle();
    };
    await lose();
    assert.deepEqual(await counts(), { missed: 3, different: 1, last_at: now() });
    assert.deepEqual((await q.row()).wakes_check, { ...old, missed: 3, last_at: now() });
    // After going back and forth, the newest time counts, also if an older Worker has written it.
    await zone("exec", `UPDATE projects SET wakes_check = json_set(wakes_check, '$.cases[1]', json('{"what":"missed","at":${now() + 7}}'))`);
    assert.equal((await counts()).last_at, now() + 7);
    // Without anything stored, it starts with every field that the older ones need.
    await zone("exec", "UPDATE projects SET wakes_check = NULL");
    await lose();
    const { since, from_revision, ...rest } = (await q.row()).wakes_check;
    assert.deepEqual([since, from_revision > 0], [now(), true]);
    assert.deepEqual(rest, { asked: { unknown: 0, time: 0, check: 0 }, late: never, time: never, missed: 1, different: 0, cases: [], last_at: now() });
  });

  for (const [then, old] of [["being archived"], ["archived"], ["deleted"], ["replaced"], ["replaced", true]]) {
    test(`a project that is ${then} during the question gets no wake from its old ${old ? "board" : "answer"}`, async t => {
      const { request, create, control, zone } = await start(t);
      const q = await create("q");
      const other = await create("other");
      for (const project of [q, other]) await project.post("claude1", "codex");
      await q.board("be", "after", old);
      const { board_name } = await q.row();
      const answer = zone("poll", ask);
      await until("the board's answer is on its way", () => control(board_name, "isWaiting"));
      if (then === "being archived") await q.board("archiveSlowly");
      const archived = q.archive();
      if (then === "being archived") await until("the archive has started", () => control(board_name, "isArchiving"));
      else await archived;
      if (then === "deleted" || then === "replaced") await q.remove();
      if (then === "replaced") await request("admin", "/api/projects", { project_id: "q" }, 201);
      await control(board_name, "goOn");
      const { targeted, failed_projects, polled_projects } = await answer;
      if (then === "being archived") await control(board_name, "finishArchive");
      await archived;
      assert.deepEqual([targeted.map(w => w.project_id), failed_projects, polled_projects], [["other"], ["q"], 1]);
      const { poll: next } = await zone("both", keep);
      assert.deepEqual([next.targeted.map(w => w.project_id), next.failed_projects, next.polled_projects], [["other"], [], then === "replaced" ? 2 : 1]);
      if (then === "replaced") assert.deepEqual((await q.row()).wakes.targeted, []);
    });
  }

  for (const mode of [ask, keep]) {
    test(`a project that is replaced while the poll waits for another one gets no wake either, ${mode ? "asked" : "from memory"}`, async t => {
      const { request, create, zone } = await start(t);
      const [fast, slow] = [await create("fast"), await create("slow")];
      for (const project of [fast, slow]) {
        await project.post("claude1", "codex");
        await project.settle();
      }
      // The slow one has to be asked in both ways, so the zone doesn't know its answer.
      await zone("exec", "UPDATE projects SET wakes = NULL WHERE project_id = 'slow'");
      await slow.board("be", "after");
      await fast.board("count");
      const answer = zone("poll", mode);
      await until("the slow answer is on its way", () => slow.board("isWaiting"));
      if (mode === ask) await until("the fast board was asked", async () => await fast.board("count") === 1);
      await fast.archive();
      await fast.remove();
      await request("admin", "/api/projects", { project_id: "fast" }, 201);
      await slow.board("goOn");
      const { targeted, failed_projects, polled_projects } = await answer;
      assert.deepEqual([targeted.map(w => w.project_id), failed_projects, polled_projects], [["slow"], ["fast"], 1]);
      const { poll: next } = await zone("both", keep);
      assert.deepEqual([next.targeted.map(w => w.project_id), next.failed_projects, next.polled_projects], [["slow"], [], 2]);
    });
  }

  test("a board that hangs or fails holds up nobody else for more than 5 seconds", async t => {
    const { create, zone, clock } = await start(t);
    await clock(null);
    const [bad, good] = [await create("bad"), await create("good")];
    for (const project of [bad, good]) await project.post("claude1", "codex");
    for (const [mode, from, to] of [["hangs", 4500, 8000], ["broken", 0, 4000], ["wrong", 0, 4000]]) {
      await bad.board("be", mode);
      const began = Date.now();
      const { targeted, failed_projects, polled_projects } = await zone("poll", ask);
      const took = Date.now() - began;
      assert.deepEqual([targeted.map(w => w.project_id), failed_projects, polled_projects], [["good"], ["bad"], 1], mode);
      assert.ok(took >= from && took < to, `${mode}: ${took} ms`);
    }
    // What the zone has kept isn't touched by that, and goes on.
    await bad.settle();
    assert.deepEqual(wakes((await zone("both", keep)).poll), ["targeted codex 1", "targeted codex 1"]);
  });

  test("a lost report is repaired by itself, also after a restart, and a timeout that arrives late changes nothing", async t => {
    const { create, zone, clock, poll } = await start(t);
    await clock(null);
    const q = await create("q");
    const behind = async () => { const { overview_revision, wakes } = await q.row(); return (await q.board("truth")).revision - Math.min(overview_revision, wakes.revision); };
    assert.equal(await behind(), 0);
    // Nobody polls, and nothing else changes.
    const newest = async () => { const { overview_revision, wakes } = await q.row(); return Math.min(overview_revision, wakes.revision); };
    for (const [losses, restart] of [[1, false], [1, true], [2, false]]) {
      await zone("lose", losses);
      const before = await newest(), now = Date.now();
      await q.post("claude1", "codex");
      await q.settle();
      assert.equal(await behind(), 1);
      const alarm = await q.board("alarmAt") - now;
      assert.ok(alarm >= 2000 && alarm < 3000, `alarm after ${alarm} ms`);
      if (restart) await q.board("restart");
      // From here on, only the zone's own list is read, so nothing but the alarm wakes the board.
      await until("the alarm repairs it", async () => await newest() === before + 1);
    }

    // The registry takes too long. The board gives up, and tries again after 2 seconds.
    await zone("hold");
    await q.post("claude1", "codex");
    // An alarm while a report is on its way starts no second one.
    await q.board("runAlarm");
    assert.equal((await zone("waiting")).length, 1);
    await until("the board tries again", async () => (await zone("waiting")).length === 2);
    // Something changes during the second try. Then both reports arrive, first the one that nobody waits for.
    await q.read("codex");
    const revisions = [await zone("deliver"), await zone("deliver")];
    assert.equal(revisions[0], revisions[1]);
    await until("the board reports the change", async () => (await zone("waiting")).length === 1);
    await zone("letGo");
    await q.settle();
    assert.equal(await behind(), 0);
    assert.deepEqual(wakes((await poll(keep, 0)).poll), []);
  });

  // The registry hangs while a poll repairs a report. The board has to know by itself if somebody waits for that.
  for (const [what, before, during, alarm] of [
    ["a lost change", q => q.post("claude1", "codex"), () => {}, true],
    ["a change that comes in meanwhile", null, q => q.post("claude1", "codex"), true],
    ["no change at all", null, () => {}, false],
  ]) {
    test(`${what} during a repair that fails ${alarm ? "is reported again after 2 seconds" : "sets no alarm"}`, async t => {
      const { create, zone, clock } = await start(t);
      await clock(null);
      const q = await create("q");
      const truth = async () => (await q.board("truth")).revision;
      if (before) {
        await zone("lose", 1);
        await before(q);
        await q.settle();
      } else await zone("exec", "UPDATE projects SET overview_revision = overview_revision - 1");
      await zone("hold");
      await zone("poll", ask);
      assert.equal((await zone("waiting")).length, 1);
      await during(q);
      // The alarm of the lost report comes during the repair and can do nothing.
      await until("the first alarm is over", async () => await q.board("alarmAt") === null);
      await q.settle();
      const next = await q.board("alarmAt");
      assert.equal(next !== null, alarm);
      await zone("letGo");
      if (!alarm) return;
      assert.ok(next - Date.now() > 1000 && next - Date.now() <= 2000, `next try in ${next - Date.now()} ms`);
      // Nobody polls anymore.
      await until("the alarm brings the change", async () => (await q.row()).overview_revision === await truth());
      assert.deepEqual(wakes((await zone("both", keep)).poll), ["targeted codex 1"]);
    });
  }

  for (const then of ["archived", "deleted", "replaced"]) {
    test(`a repair that comes after the project was ${then} changes nothing`, async t => {
      const { request, create, control, zone, clock } = await start(t);
      await clock(null);
      const q = await create("q");
      await zone("lose", 1);
      await q.post("claude1", "codex");
      await q.settle();
      const { board_name } = await q.row();
      assert.ok(await control(board_name, "alarmAt"));
      await q.archive();
      if (then !== "archived") await q.remove();
      if (then === "replaced") await request("admin", "/api/projects", { project_id: "q" }, 201);
      const before = await zone("rows");
      await until("the alarm is over", async () => await control(board_name, "alarmAt") === null);
      await control(board_name, "settle");
      assert.deepEqual(await zone("rows"), before);
    });
  }

  test("if nothing repairs a lost report, the next regular question does, and it counts as missed", async t => {
    const { create, zone, poll, clock, now } = await start(t);
    const q = await create("q");
    const { checked_at } = await q.row();
    // The alarm would come in 2 seconds, but not on this clock.
    await clock(checked_at + 20 * second);
    await zone("lose", 1);
    await q.post("claude1", "codex");
    await q.settle();
    await clock(checked_at + minute - 1);
    const { poll: kept, asked, truth } = await zone("both", keep);
    assert.deepEqual([wakes(kept), asked, wakes(truth[0])], [[], 0, ["targeted codex 1"]]);
    await clock(checked_at + minute);
    assert.deepEqual(wakes((await poll(keep, 1)).poll), ["targeted codex 1"]);
    assert.deepEqual(await q.check(), { checked_at: now(), missed: 1, different: 0, last_at: now() });
    // The question also makes the board report the rest, so the overview is right again, too.
    await q.settle();
    assert.equal((await q.row()).overview_revision, truth[0].revision);

    // A project whose very first reports got lost.
    await zone("lose", 9);
    const other = await create("other");
    await zone("lose", 0);
    assert.equal((await other.row()).wakes, null);
    await poll(keep, 1);
    await poll(keep, 0);
    assert.deepEqual(await other.check(), { checked_at: now(), missed: 1, different: 0, last_at: now() });
  });

  // With an older report on its way, the new one waits for it. The older one arrives after the restart and looks new.
  for (const older of [false, true]) {
    test(`if a board restarts before its report is out, every agent still gets its offer${older ? ", also if an older report comes in late" : ""}`, async t => {
      const { create, zone, tick, now } = await start(t);
      const q = await create("q", ["claude1", "claude2", "codex", "cursor"]);
      await tick(second);
      await zone("hold");
      if (older) await q.beat("claude1", "busy");
      const { id } = await q.post("claude1", "any");
      await until("a report is on its way", async () => (await zone("waiting")).length === 1);
      await q.board("restart");
      if (!older) await zone("vanish");
      // Nothing would repeat the report.
      assert.equal(await q.board("alarmAt"), null);
      const from = now(), seen = [], said = [];
      for (let i = 1; i <= 20; i++) {
        await tick(15 * second);
        if (older && i === 3) await zone("letGo");
        const { poll: answer, truth } = await zone("both", keep);
        for (const [list, value] of [[seen, answer], [said, truth[0]]]) {
          const text = wakes(value).join();
          if (list.at(-1)?.[1] !== text) list.push([(now() - from) / second, text]);
        }
      }
      // The board has offered it from the start. The zone doesn't know that until its first regular question.
      const later = said.slice(1);
      assert.deepEqual(later.map(([at]) => at), [90, 180, 270]);
      assert.equal(later[2][1], `escalation cos ${id} 1`);
      assert.deepEqual(seen, [[15, ""], [60, said[0][1]], ...later]);
      const { missed, different } = await q.check();
      assert.deepEqual([missed, different], [1, 0]);
    });
  }

  test("the regular question also corrects an answer that is wrong without any change, and counts it", async t => {
    const { create, zone, poll, clock } = await start(t);
    const q = await create("q");
    await q.post("claude1", "codex");
    await q.settle();
    const { checked_at } = await q.row();
    // Somebody writes past the board. That's what a change without a report would look like.
    await q.board("exec", "UPDATE agents SET status = 'offline' WHERE agent_id = 'codex'");
    await clock(checked_at + minute - 1);
    const { poll: kept, asked, truth } = await zone("both", keep);
    assert.deepEqual([kept.targeted[0].status, asked, truth[0].targeted[0].status], ["idle", 0, "offline"]);
    await clock(checked_at + minute);
    await poll(keep, 1);
    await poll(keep, 0);
    const { missed, different } = await q.check();
    assert.deepEqual([missed, different], [0, 1]);
  });

  test("a poll has its answer even if the zone or a board can't save anything", async t => {
    const { create, poll, tick, zone } = await start(t);
    const [q, other] = [await create("q"), await create("other")];
    for (const project of [q, other]) await project.post("claude1", "codex");
    for (const project of [q, other]) await project.settle();
    const refuse = (table, what) => `CREATE TRIGGER refuse BEFORE ${what} ON ${table} BEGIN SELECT RAISE(ABORT, 'no more writes today'); END`;
    await zone("exec", refuse("projects", "UPDATE"));
    // After an hour, a board wants to report again, too.
    await q.board("exec", refuse("settings", "INSERT"));
    await tick(61 * minute);
    for (const mode of [ask, keep, ask]) {
      assert.deepEqual(wakes((await poll(mode, 2)).poll), ["targeted codex 1", "targeted codex 1"]);
      await tick(15 * second);
    }
    await zone("exec", "DROP TRIGGER refuse");
    await q.board("exec", "DROP TRIGGER refuse");
    await poll(ask, 2);
    for (const project of [q, other]) await project.settle();
    await poll(keep, 0);
  });

  test("a much older board that doesn't report its wakes is asked every time, and counts for nothing", async t => {
    const { create, zone, poll } = await start(t);
    await zone("oldVersion", true);
    const q = await create("q");
    await q.board("be", null, true);
    await q.post("claude1", "codex");
    await q.settle();
    for (const mode of [ask, keep, keep]) assert.deepEqual(wakes((await poll(mode, 1)).poll), ["targeted codex 1"]);
    const { wakes: kept, wakes_check, overview_revision } = await q.row();
    assert.deepEqual([kept, wakes_check, overview_revision > 0], [null, null, true]);
    // The new version takes over with the next change.
    await zone("oldVersion", false);
    await q.board("be", null);
    await q.beat("codex", "busy");
    await q.settle();
    await poll(keep, 0);
    // On the way back, the old one reports without wakes. Then what was kept is too old to be used.
    await zone("oldVersion", true);
    await q.board("be", null, true);
    await q.read("codex");
    await q.settle();
    assert.deepEqual(wakes((await poll(keep, 1)).poll), []);
  });

  test("after an update, each quiet board reports once by itself, and says which version wrote the report", async t => {
    const { create, zone, poll, tick, request } = await start(t);
    const [q, other] = [await create("q"), await create("other")];
    await q.post("claude1", "codex", { kind: "task" });
    await q.settle();
    const seen = async () => Object.fromEntries((await request("viewer", "/api/overview")).projects.map(p => [p.project_id, [p.overview?.version, p.overview?.open_total, p.reported_at]]));
    const before = await seen();
    assert.deepEqual([before.q.slice(0, 2), before.other.slice(0, 2)], [[version, 1], [version, 0]]);
    const round = async () => { await tick(minute); await poll(keep, 2); for (const project of [q, other]) await project.settle(); return seen(); };
    assert.deepEqual(await round(), before, "without an update, a quiet board has nothing to say");
    // The reports are from a version that doesn't say who it is and one that does, and both had lost the task.
    for (const [by, id] of [["json_remove(overview, '$.version')", "q"], ["json_set(overview, '$.version', '1.9.9')", "other"]]) {
      await zone("exec", `UPDATE projects SET overview = json_set(${by}, '$.open_total', 7) WHERE project_id = '${id}'`);
    }
    const after = await round();
    assert.deepEqual([after.q.slice(0, 2), after.other.slice(0, 2)], [[version, 1], [version, 0]]);
    for (const id of ["q", "other"]) assert.ok(after[id][2] > before[id][2], id);
    assert.deepEqual(await round(), after, "once is enough");
    // A report that couldn't be read isn't sent again with every question.
    await zone("exec", "UPDATE projects SET overview = NULL WHERE project_id = 'q'");
    const revision = (await q.row()).overview_revision;
    await round();
    assert.equal((await q.row()).overview_revision, revision);
    assert.deepEqual([(await q.check()).missed, (await q.check()).different], [0, 0]);
  });

  test("while old and new parts run side by side, no board is asked for the same report again and again", async t => {
    const { create, zone, poll, tick, request } = await start(t);
    const q = await create("q");
    await q.post("claude1", "codex", { kind: "task" });
    await q.settle();
    // How often the board has reported in five minutes, and what the last report says.
    const five = async () => {
      const { overview_revision: before } = await q.row();
      for (let i = 0; i < 5; i++) { await tick(minute); await poll(keep, 1); await q.settle(); }
      const { projects: [{ overview }] } = await request("viewer", "/api/overview");
      return [(await q.row()).overview_revision - before, overview.version, overview.open_total];
    };
    assert.deepEqual(await five(), [0, version, 1]);
    // First the zone is new and the board old, and then the other way round. In between, somebody posts something.
    for (const [part, set] of [["board", on => q.board("beforeVersions", on)], ["zone", on => zone("beforeVersions", on)]]) {
      await set(true);
      await q.beat("codex", "busy");
      await q.settle();
      assert.deepEqual(await five(), [0, undefined, 1], `an old ${part}`);
      await set(false);
      assert.deepEqual(await five(), [1, version, 1], `the ${part} is updated, too`);
    }
    // An old report that was on its way for a long time doesn't replace the new one.
    const { board_name, overview_revision: revision } = await q.row();
    await zone("report", board_name, { revision: revision - 1, newest: 1 }, { agents: [], open_total: 9 }, null);
    assert.deepEqual(await five(), [0, version, 1]);
  });

  test("an answer that is too big or isn't what it should be is never kept", async t => {
    const { create, zone, poll, tick } = await start(t);
    const q = await create("q");
    const { board_name, overview_revision: revision, wakes: kept } = await q.row();
    const report = wakes => zone("report", board_name, { revision: revision + 5, newest: 1 }, {}, wakes);
    const good = { ...kept, revision: revision + 5, at: kept.at + 1 };
    for (const [what, wrong] of [
      ["another version", { ...good, v: 2 }],
      ["another change than the report's", { ...good, revision: revision + 4 }],
      ["another project", { ...good, escalations: [{ kind: "escalation", project_id: "other", agent_id: "cos", max_post_seq: 1, harness: "cos", account: null, session_id: null, status: null, updated_at: null, post_id: 1, rotation: 1 }] }],
      ["an end before its start", { ...good, changes_at: good.at }],
      ["a missing list", { ...good, targeted: undefined }],
      ["nothing", null],
    ]) {
      await report(wrong);
      assert.deepEqual((await q.row()).wakes, kept, what);
    }
    await tick(second);
    // The board is behind that made-up report, so what it says isn't kept either. But it's what the poll gets.
    await poll(keep, 1);
    await poll(keep, 1);

    const big = await create("big");
    await big.board("exec", `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 1500)
      INSERT INTO posts (author, "to", body, kind, status, created_at, updated_at) SELECT 'codex', 'any', 'x', 'note', 'open', ${start0}, ${start0} FROM seq;
      INSERT INTO tasks (id, giver, holder, kind, told_in, given_at, news_at) SELECT id, author, "to", kind, id, created_at, created_at FROM posts`);
    await big.beat("codex", "busy");
    await big.settle();
    const { poll: answer } = await poll(keep, 2);
    assert.equal(answer.escalations.length, 1500);
    await poll(keep, 2);
    assert.ok(JSON.stringify((await big.row()).wakes).length < 1000);
  });

  test("no session and no address leaves the zone with the projects or the overview", async t => {
    const { request, create, poll, clock } = await start(t);
    const q = await create("q", ["claude1", "claude2", "codex", "cursor"]);
    for (const agent of ["claude2", "codex", "cursor"]) await q.post("claude1", agent);
    await q.settle();
    await q.board("exec", "UPDATE agents SET status = 'offline'");
    await clock((await q.row()).checked_at + minute);
    await poll(keep, 1);
    assert.equal((await q.check()).different, 1);
    for (const [role, path] of [["cos", "/api/overview"], ["viewer", "/api/overview"], ["admin", "/api/overview"], ["admin", "/api/projects"], ["codex", "/api/projects"]]) {
      const text = JSON.stringify(await request(role, path));
      for (const hidden of [...Object.values(sessions), "session_id\":", "last_read_seq", "board_name", "a secret text"]) assert.ok(!text.includes(hidden), `${role} ${path}: ${hidden}`);
    }
  });
});
