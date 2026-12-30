import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { localWorker } from "./worker.mjs";

const seats = ["claude1", "claude2", "codex", "cursor", "cos"];
const codexSession = randomUUID();

async function start(t, overrides) {
  const request = await localWorker(fn => t.after(fn), overrides, "zone-a", { entry: "test/metered-worker.mjs", windowSeconds: 90 });
  async function call(op, input) {
    const response = await fetch(new URL("/metered/" + op, request.origin), { method: "POST", body: JSON.stringify(input) });
    assert.equal(response.status, 200, op);
    return response.json();
  }
  async function create(id, agents = seats) {
    await request("admin", "/api/projects", { project_id: id, name: "Demo", repo: "example/demo", description: "secret description" }, 201);
    for (const seat of agents) {
      await request(seat, `/api/projects/${id}/agents`, {
        harness: seat.startsWith("claude") ? "claude" : seat, status: "idle", capabilities: ["secret capability"],
        session_id: seat === "codex" ? codexSession : "session_secret_" + seat,
      });
    }
    const path = `/api/projects/${id}`;
    return {
      post: (from, input, status = 201) => request(from, path + "/posts", { body: "text", ...input }, status),
      read: seat => request(seat, path + "/posts?max_bytes=262144"),
      beat: (seat, status) => request(seat, path + "/agents/heartbeat", { status }),
      act: (seat, id, action, input = {}, status = 200) => request(seat, `${path}/posts/${id}/${action}`, input, status),
      // What the page gets, once the last report is through.
      async see() {
        await call("settle", { ids: [id] });
        return (await request("viewer", "/api/overview")).projects.find(p => p.project_id === id).overview;
      },
      reports: async () => {
        await call("settle", { ids: [id] });
        return (await call("drain", { ids: [id] })).reports;
      },
    };
  }
  return { request, call, create };
}
const ids = list => list.map(({ id }) => id);

describe("the overview", { concurrency: 3 }, () => {
  test("only the named fields leave the board, and only two texts", async t => {
    const { request, create, call } = await start(t);
    const board = await create("demo");
    const secret = name => ({ body: `secret body of ${name}\nsecret second line` });
    const task = await board.post("claude1", { to: "claude2", kind: "task", title: "Build the page", ...secret("a task") });
    await board.post("claude1", { to: "cursor", kind: "run_sheet", ...secret("a run sheet without a title") });
    await board.post("claude1", { to: "codex", kind: "note", title: "secret title of a note", ...secret("a note") });
    await board.post("claude1", { to: "all", title: "secret title of an announcement", ...secret("an announcement") });
    const grab = await board.post("claude1", { to: "any", title: "Who can test?", ...secret("a grab") });
    const { claim_epoch } = await board.act("codex", grab.id, "claim");
    await board.act("codex", grab.id, "complete", { claim_epoch, result: "secret result" });
    const again = await board.post("claude1", { to: "any", title: "Who can write?", ...secret("a second grab") });
    const claim = await board.act("codex", again.id, "claim");
    await board.act("codex", again.id, "release", { claim_epoch: claim.claim_epoch, reason: "secret reason" });
    const question = await board.post("claude1", { to: "operator", title: "May we go live?", body: "Tested in all zones.", reply_to: task.id });
    const closed = await board.post("codex", { to: "operator", title: "Which color?", body: "secret text of a closed question" });
    const answer = await board.post("cos", { to: "codex", reply_to: closed.id, done: true, ...secret("an answer") });
    const plan = await board.post("claude1", { to: "all", kind: "plan", title: "secret title of the plan", body: "- The page\n\n• The poller\n  15. January: the release  \n" });

    const seen = await board.see();
    const text = JSON.stringify(await request("viewer", "/api/overview"));
    assert.doesNotMatch(text, /secret/i);
    for (const hidden of [codexSession, "session_", ...Object.values(request.tokens)]) assert.ok(!text.includes(hidden));
    // The exact names. A new field has to be added here on purpose.
    const names = list => [...new Set(list.map(o => Object.keys(o).sort().join(" ")))];
    assert.deepEqual(Object.keys(seen).sort(), ["agents", "answered_total", "finished", "open", "open_total", "plan", "questions", "questions_closed", "questions_total"]);
    assert.deepEqual(names(seen.agents), ["acted_at agent_id heartbeat_at since status"]);
    assert.deepEqual(names(seen.open), ["claimed_by created_at from id kind lease_expires_at news_at part_of started status title to"]);
    assert.deepEqual(names(seen.finished), ["closed_at closed_by closed_in created_at from id kind part_of title to verdict"]);
    assert.deepEqual(names(seen.questions), ["created_at from id part_of text title"]);
    assert.deepEqual(names(seen.questions_closed), ["closed_at closed_by closed_in created_at from id part_of title"]);
    const [project] = (await request("viewer", "/api/overview")).projects;
    assert.deepEqual(Object.keys(project).sort(), ["name", "overview", "project_id", "repo", "reported_at", "status", "wakes_check"]);
    assert.deepEqual(Object.keys(project.wakes_check).sort(), ["checked_at", "different", "last_at", "missed"]);

    assert.deepEqual(seen.open.map(p => p.title), ["Who can write?", null, "Build the page"]);
    assert.deepEqual(ids(seen.finished), [grab.id]);
    assert.deepEqual(seen.questions.map(({ id, title, text, from, part_of }) => ({ id, title, text, from, part_of })),
      [{ id: question.id, title: "May we go live?", text: "Tested in all zones.", from: "claude1", part_of: task.id }]);
    assert.deepEqual(seen.questions_closed.map(q => [q.id, q.closed_by, q.closed_in]), [[closed.id, "cos", answer.id]]);
    assert.deepEqual([seen.plan.id, seen.plan.lines, seen.plan.lines_total], [plan.id, ["The page", "The poller", "15. January: the release"], 3]);

    // The registry checks the same list again, whatever a board sends.
    const address = await call("address", { id: "demo" });
    const more = { ...seen, secret: "secret", open: seen.open.map(p => ({ ...p, body: "secret", first_line: "secret" })) };
    await call("report", { args: [address, { revision: 1e6, newest: 1e6 }, more] });
    const checked = (await request("viewer", "/api/overview")).projects[0].overview;
    assert.deepEqual(checked, seen);
    // Something else entirely isn't shown at all, and the page can tell.
    await call("report", { args: [address, { revision: 1e6 + 1, newest: 1e6 }, { ...seen, open: "secret" }] });
    assert.equal((await request("viewer", "/api/overview")).projects[0].overview, null);
  });

  test("texts are cut by whole characters, with a mark, and the lists have limits and totals", async t => {
    const { create } = await start(t);
    const board = await create("demo", ["claude1"]);
    for (const [length, expected] of [[599, 599], [600, 600], [601, 600]]) {
      const { id } = await board.post("claude1", { to: "operator", title: "Q" + length, body: "🙂".repeat(length) });
      const { text } = (await board.see()).questions.find(q => q.id === id);
      assert.equal([...text].length, expected);
      assert.equal(text, "🙂".repeat(length > 600 ? 599 : length) + (length > 600 ? "…" : ""));
    }
    await board.post("claude1", { to: "all", kind: "plan", body: Array.from({ length: 12 }, (_, i) => "- " + "é".repeat(198 + i)).join("\n") });
    const { plan } = await board.see();
    assert.deepEqual([plan.lines.length, plan.lines_total], [10, 12]);
    assert.deepEqual(plan.lines.map(line => [...line].length), [198, 199, 200, 200, 200, 200, 200, 200, 200, 200]);
    assert.deepEqual(plan.lines.map(line => line.endsWith("…")), [false, false, false, true, true, true, true, true, true, true]);

    // The oldest question first, and none of the newer tasks pushes it out.
    for (let i = 0; i < 19; i++) await board.post("claude1", { to: "operator", title: "More " + i });
    for (let i = 0; i < 105; i++) await board.post("claude1", { to: "codex", kind: "task", title: "Task " + i });
    const seen = await board.see();
    assert.deepEqual([seen.questions.length, seen.questions_total, seen.questions[0].title], [20, 22, "Q599"]);
    assert.deepEqual([seen.open.length, seen.open_total, seen.open[0].title], [100, 105, "Task 104"]);
  });

  test("nothing that is unfinished disappears without a number, and a closed question stays for 7 days", async t => {
    const { create, call } = await start(t);
    const board = await create("demo", ["claude1", "codex"]);
    const question = await board.post("codex", { to: "operator", title: "Which one?" });
    await board.post("codex", { to: "all", reply_to: question.id, done: true });
    const tasks = [];
    for (let i = 0; i < 55; i++) {
      const { id } = await board.post("claude1", { to: "codex", kind: "task", title: "Task " + i });
      await board.post("codex", { to: "claude1", reply_to: id, body: "I need access first " + i });
      tasks.push(id);
    }
    await call("exec", { id: "demo", text: `UPDATE posts SET updated_at = updated_at - ${8 * 24 * 60 * 60_000} WHERE id IN (${tasks.slice(0, 5)})` });
    await board.post("claude1", { to: "codex", body: "news" });
    let seen = await board.see();
    assert.deepEqual([seen.open.length, seen.open_total, seen.answered_total], [50, 0, 55]);
    for (const id of tasks.slice(5)) await board.post("codex", { to: "claude1", reply_to: id, done: true, body: "Done " + id });
    seen = await board.see();
    // The old ones are still there.
    assert.deepEqual([ids(seen.open).sort((a, b) => a - b), seen.answered_total, seen.finished.length], [tasks.slice(0, 5), 5, 50]);
    for (let i = 0; i < 60; i++) {
      const { id } = await board.post("claude1", { to: "codex", kind: "task", title: "More " + i });
      await board.post("codex", { to: "claude1", reply_to: id, done: true, body: "Done " + id });
    }
    seen = await board.see();
    assert.deepEqual([seen.finished.length, ids(seen.questions_closed)], [50, [question.id]]);
  });

  test("a finished review shows its verdict, and the same plan sent again counts again", async t => {
    const { create } = await start(t);
    const board = await create("demo");
    const expected = [["APPROVED: PR #1 at abc", "approved"], ["\n CHANGE FIRST: PR #1 at abc\nsecret", "change_first"], ["Looks fine", null]];
    for (const [body] of expected) {
      const { id } = await board.post("claude1", { to: "codex", kind: "review", title: body.trim().split("\n")[0] });
      await board.post("codex", { to: "claude1", kind: "review", reply_to: id, body });
    }
    assert.deepEqual((await board.see()).finished.map(p => p.verdict).reverse(), expected.map(([, verdict]) => verdict));

    const plan = { to: "all", kind: "plan", body: "- The page" };
    const { id } = await board.post("claude1", plan);
    await board.post("codex", { ...plan, body: "- My own steps" });
    assert.equal((await board.see()).plan.from, "codex");
    assert.equal((await board.post("claude1", plan, 200)).duplicate, true);
    assert.equal((await board.see()).plan.id, id);
    await board.reports();
    await board.post("claude1", plan, 200);
    assert.equal(await board.reports(), 0);
  });

  test("a task goes from sent to started to answered to done, and the agents only do what they do today", async t => {
    const { create, call, request } = await start(t);
    const board = await create("demo");
    const find = async id => {
      const { open, finished } = await board.see();
      const task = open.find(p => p.id === id);
      return task ? [task.status, task.started] : finished.some(p => p.id === id) ? "finished" : null;
    };
    const { id } = await board.post("claude1", { to: "claude2", kind: "task", title: "Build it" });
    assert.deepEqual(await find(id), ["open", false]);
    await board.read("claude2");
    assert.deepEqual(await find(id), ["open", true]);
    const update = await board.post("claude2", { to: "claude1", kind: "status", reply_to: id, wake: false });
    assert.deepEqual(update.task, { id, status: "open" });
    // The reminder comes with the call that every agent makes at the end of a wake.
    assert.equal((await board.beat("claude2", "busy")).open_tasks, undefined);
    const idle = await board.beat("claude2", "idle");
    assert.deepEqual([idle.open_tasks, idle.open_tasks_total], [[{ id, to: "claude2", title: "Build it", status: "open" }], 1]);
    assert.match(idle.open_tasks_hint, /done: true/);
    assert.equal((await board.beat("codex", "idle")).open_tasks, undefined);

    const answer = await board.post("claude2", { to: "claude1", kind: "status", reply_to: update.id });
    assert.deepEqual(answer.task, { id, status: "answered" });
    assert.deepEqual(await find(id), ["answered", true]);
    assert.equal((await board.beat("claude2", "idle")).open_tasks[0].status, "answered");
    const end = await board.post("claude2", { to: "claude1", reply_to: answer.id, wake: false, done: true, body: "finished" });
    assert.deepEqual(end.task, { id, status: "done" });
    assert.equal(await find(id), "finished");
    assert.equal((await board.beat("claude2", "idle")).open_tasks, undefined);
    const [task] = (await board.see()).finished;
    assert.deepEqual([task.closed_by, task.closed_in], ["claude2", end.id]);

    // For any: claimed, given back, and completed.
    const grab = await board.post("claude1", { to: "any", title: "Test it" });
    assert.deepEqual(await find(grab.id), ["open", false]);
    const { claim_epoch, lease_expires_at } = await board.act("codex", grab.id, "claim");
    const claimed = (await board.see()).open.find(p => p.id === grab.id);
    // The page compares the end of the claim with the time, so nobody has to report it.
    assert.deepEqual([claimed.status, claimed.started, claimed.claimed_by, claimed.lease_expires_at], ["claimed", true, "codex", lease_expires_at]);
    await board.act("codex", grab.id, "release", { claim_epoch });
    assert.deepEqual(await find(grab.id), ["open", false]);
    const late = await board.act("codex", grab.id, "claim", { lease_seconds: 30 });
    assert.deepEqual((await board.beat("codex", "idle")).open_tasks.map(p => [p.id, p.status]), [[grab.id, "claimed"]]);
    // Once the claim has expired, the work is on offer again. So nobody tells its last holder to finish it.
    await call("elapse", { id: "demo", ms: 31_000 });
    for (const seat of seats) await board.beat(seat, seat === "cursor" ? "idle" : "busy");
    assert.deepEqual((await request("poller", "/api/poll")).open_grab_offers.map(w => [w.post_id, w.agent_id]), [[grab.id, "cursor"]]);
    assert.equal((await board.beat("codex", "idle")).open_tasks, undefined);
    assert.ok(late.claim_epoch > claim_epoch);
    const second = await board.act("codex", grab.id, "claim");
    await board.act("codex", grab.id, "complete", { claim_epoch: second.claim_epoch });
    assert.equal(await find(grab.id), "finished");
  });

  test("the same post sent again changes nothing, and another word on done corrects the first post", async t => {
    const { create, request } = await start(t);
    const board = await create("demo");
    const { id } = await board.post("claude1", { to: "claude2", kind: "task", title: "Build it" });
    const reply = { to: "claude1", kind: "status", reply_to: id, body: "It's built." };
    const first = await board.post("claude2", reply);
    assert.deepEqual(first.task, { id, status: "answered" });
    await board.read("claude1");
    const corrected = await board.post("claude2", { ...reply, done: true }, 200);
    assert.deepEqual([corrected.id, corrected.duplicate, corrected.task], [first.id, true, { id, status: "done" }]);
    // No second wake for it.
    assert.deepEqual((await request("poller", "/api/poll")).targeted.map(w => w.agent_id), ["claude2"]);
    // Somebody opens it again. A late repeat of the old post can't close it.
    await board.post("claude1", { to: "claude2", reply_to: id, done: false, body: "Not yet." });
    for (const done of [true, undefined]) assert.equal((await board.post("claude2", { ...reply, done }, 200)).task.status, "open");
    assert.equal((await board.post("claude2", { ...reply, done: false }, 200)).task.status, "open");
    assert.equal((await board.post("claude2", { ...reply, done: true }, 200)).task.status, "done");
    // The replacement was first sent without the word, so it joined the old task. Now it's a task of its own.
    const other = await board.post("claude1", { to: "codex", kind: "task", title: "Old", body: "old" });
    const added = await board.post("claude1", { to: "codex", kind: "task", title: "New", reply_to: other.id });
    assert.deepEqual(ids((await board.see()).open), [other.id]);
    await board.post("claude1", { to: "codex", kind: "task", title: "New", reply_to: other.id, done: true }, 200);
    const seen = await board.see();
    assert.deepEqual([ids(seen.open), seen.finished.map(p => p.id).includes(other.id)], [[added.id], true]);
  });

  test("a lost report changes no answer, and the next question to the board repairs it", async t => {
    const { create, call } = await start(t);
    const board = await create("demo");
    await board.see();
    await call("lose", { count: 1 });
    const { id } = await board.post("claude1", { to: "codex", kind: "task", title: "Late" });
    assert.deepEqual(ids((await board.see()).open), []);
    await call("poll", { ask: true });
    assert.deepEqual(ids((await board.see()).open), [id]);
  });

  test("a quiet board that Cloudflare has removed from memory reports nothing again", async t => {
    const { request, create, call } = await start(t);
    const board = await create("demo");
    await board.post("claude1", { to: "codex", kind: "task", title: "Build it" });
    await board.reports();
    // Real pauses, because this is about what survives them. Without a request, a board lives for ten seconds.
    for (let i = 0; i < 2; i++) {
      await sleep(13_000);
      await request("poller", "/api/poll");
      assert.equal(await board.reports(), 0);
    }
    // Lost, and then removed from memory, too.
    await call("lose", { count: 1 });
    const { id } = await board.post("claude1", { to: "cursor", kind: "task", title: "Late" });
    await sleep(13_000);
    await request("poller", "/api/poll");
    assert.ok(ids((await board.see()).open).includes(id));
  });

  test("the registry takes only a newer report, of exactly this board, while it's active", async t => {
    const { request, create, call } = await start(t);
    const board = await create("demo");
    const { id } = await board.post("claude1", { to: "codex", kind: "task", title: "Build it" });
    const seen = await board.see();
    const address = await call("address", { id: "demo" });
    const project = async () => (await request("viewer", "/api/overview")).projects.find(p => p.project_id === "demo");
    const report = (name, revision, open) => call("report", { args: [name, { revision, newest: id }, { ...seen, open }] });
    await report(address, 1000, []);
    assert.deepEqual((await project()).overview.open, []);
    // The same again, an older one that arrives late, and one from another board.
    for (const [name, revision] of [[address, 1000], [address, 999], [address, 1], ["demo:" + randomUUID(), 2000], ["demo", 2000], ["other", 2000]]) {
      await report(name, revision, seen.open);
      assert.deepEqual((await project()).overview.open, [], `${name} ${revision}`);
    }
    await report(address, 1001, seen.open);
    assert.deepEqual(ids((await project()).overview.open), [id]);

    // Nobody could close anything on an archived board, so the overview doesn't show it.
    await request("admin", "/api/projects/demo/archive", {});
    await report(address, 3000, seen.open);
    assert.deepEqual(await project(), { project_id: "demo", name: "Demo", repo: "example/demo", status: "archived" });
    await request("admin", "/api/projects/demo?confirm=demo", undefined, 200, "DELETE");
    await report(address, 4000, seen.open);
    assert.equal(await project(), undefined);
    // A new project with the same ID, and a report of the old one that was still on its way.
    await request("admin", "/api/projects", { project_id: "demo" }, 201);
    await report(address, 5000, seen.open);
    assert.equal((await project()).overview, null);
  });

  test("changes by an older Worker show up, although it doesn't count them, and old posts stay out", async t => {
    const { create, call } = await start(t);
    const board = await create("demo");
    const { id } = await board.post("claude1", { to: "codex", kind: "task", title: "Build it" });
    await board.see();
    await board.reports();
    const insert = (kind, title, reply_to) => call("exec", { id: "demo", text: `INSERT INTO posts (author, "to", body, title, kind, reply_to, created_at, updated_at)
      VALUES ('claude1', 'cursor', 'old', '${title}', '${kind}', ${reply_to}, ${Date.now()}, ${Date.now()})` });
    await insert("task", "Sent by the older Worker", "NULL");
    await call("poll", { ask: true });
    assert.equal(await board.reports(), 1);
    assert.deepEqual(ids((await board.see()).open), [id]);
    // Once it's known, that's it.
    await call("poll", { ask: true });
    assert.equal(await board.reports(), 0);
    // A reply to a post from before isn't about a task, and it isn't refused either.
    assert.equal((await board.post("cursor", { to: "claude1", reply_to: id + 1, done: true })).task, undefined);
    // Without any post, an hour is the limit.
    await call("exec", { id: "demo", text: "UPDATE posts SET status = 'done' WHERE id = " + id });
    await board.reports();
    await call("poll", { ask: true });
    assert.equal(await board.reports(), 0);
  });

  test("each agent has a line, also cos without a registration, and a status has its real start", async t => {
    const { create, call } = await start(t);
    const board = await create("demo", ["claude1", "codex"]);
    const line = async agent => (await board.see()).agents.find(a => a.agent_id === agent);
    assert.deepEqual(await line("cos"), { agent_id: "cos", status: null, since: null, heartbeat_at: null, acted_at: null });
    const { id } = await board.post("claude1", { to: "cos", kind: "task", title: "Merge it" });
    assert.equal((await board.see()).open[0].started, false);
    await board.read("cos");
    assert.equal((await board.see()).open[0].started, true);

    const busy = await board.beat("codex", "busy");
    await sleep(20);
    await board.reports();
    // The same status again is reported, too, because the server looks at its time. The status keeps its real start.
    const again = await board.beat("codex", "busy");
    assert.equal(await board.reports(), 1);
    const { since, heartbeat_at: beat } = await line("codex");
    assert.deepEqual([since, beat], [busy.updated_at, again.updated_at]);
    assert.ok(beat > since);
    // After some work, it says that the agent has finished it.
    await board.post("claude1", { to: "codex", body: "a note" });
    await sleep(5);
    await board.beat("claude1", "idle");
    const { heartbeat_at, acted_at } = await line("claude1");
    assert.ok(heartbeat_at > acted_at);
    // What the board says about an agent stays as it was.
    assert.deepEqual(Object.keys(busy).sort(), ["account", "agent_id", "capabilities", "harness", "last_read_seq", "session_id", "status", "updated_at"]);
    assert.ok(id && call);
  });
});
