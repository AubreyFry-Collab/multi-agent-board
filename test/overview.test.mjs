import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { view } from "../page/view.ts";
import { wrongRows } from "./steps.mjs";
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
    assert.deepEqual(Object.keys(seen).sort(), ["agents", "answered_total", "finished", "lead", "open", "open_total", "plan", "questions", "questions_closed", "questions_total", "version"]);
    assert.deepEqual(names(seen.agents), ["acted_at agent_id heartbeat_at since status unread_since"]);
    assert.deepEqual(names(seen.open), ["claimed_by created_at from id kind lease_expires_at news_at part_of started status title to"]);
    assert.deepEqual(names(seen.finished), ["about closed_at closed_by closed_in created_at from how id kind part_of title to verdict"]);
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
    // A board from before 1.8.0 doesn't say who leads.
    const { lead, ...before } = seen;
    await call("report", { args: [address, { revision: 1e6 + 1, newest: 1e6 }, before] });
    assert.deepEqual((await request("viewer", "/api/overview")).projects[0].overview, before);
    // Something else entirely isn't shown at all, and the page can tell.
    await call("report", { args: [address, { revision: 1e6 + 2, newest: 1e6 }, { ...seen, open: "secret" }] });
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
    await call("exec", { id: "demo", text: `UPDATE tasks SET news_at = news_at - ${8 * 24 * 60 * 60_000} WHERE id IN (${tasks.slice(0, 5)})` });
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

  // What the page shows at the end: the column, the result and who gave it.
  test("a finished review shows its reviewer's last result, whatever comes after it", async t => {
    const { request, create, call } = await start(t);
    const board = await create("demo");
    const commits = ["a", "b"].map(c => c.repeat(40));
    const expected = {};
    async function review(title, wanted, steps, { giver = "claude1", kind = "review" } = {}) {
      expected[title] = wanted;
      const { id } = await board.post(giver, { to: "codex", kind, title });
      const say = (from, body, more = {}) => board.post(from, { to: from === "codex" ? giver : "codex", reply_to: id, body, ...more });
      await steps({
        id, say,
        ok: (about = "PR #1", commit = 0, more = {}) => say("codex", `APPROVED: ${about} at ${commits[commit]}`, { kind: "review", ...more }),
        no: (about = "PR #1", commit = 0, more = {}) => say("codex", `CHANGE FIRST: ${about} at ${commits[commit]}`, { kind: "review", ...more }),
        end: (body = "Closing it", from = giver) => say(from, body, { done: true, wake: false }),
      });
    }
    const approved = "done approved codex", changes = "doing changes codex", dropped = "rounds null claude1";
    await review("approved", approved, async r => { await r.ok(); });
    await review("approved, then closed by the giver", approved, async r => { await r.ok(); await r.end(); });
    await review("approved, then closed by the giver with other words", approved, async r => { await r.ok(); await r.end("CHANGE FIRST: PR #2"); });
    await review("approved, and the reviewer says that it's finished", approved, async r => { await r.ok(); await r.say("codex", "That's all", { done: true, wake: false }); });
    await review("a run sheet, approved and closed by claude1", approved, async r => { await r.ok("run sheet #5"); await r.end("Closing it", "claude1"); }, { giver: "claude2", kind: "run_sheet" });
    // Taken back: also in a note, because somebody could go on with it otherwise.
    await review("taken back", changes, async r => { await r.ok(); await r.no(); });
    for (const kind of ["note", "status"]) await review("taken back in a " + kind, changes, async r => { await r.ok(); await r.no("PR #1", 0, { kind, done: true }); });
    await review("taken back without a commit", changes, async r => { await r.ok(); await r.say("codex", "CHANGE FIRST: wait, one test is missing"); });
    await review("taken back after the merge was asked for", changes, async r => {
      const { id } = await r.ok();
      await board.post("claude1", { to: "cos", kind: "task", title: "Merge it", reply_to: id });
      await r.no();
    });
    await review("opened again in words, then dropped", dropped, async r => { await r.ok(); await r.say("codex", "I was wrong", { done: false }); await r.end(); });
    // An open review takes any answer of its reviewer with the fixed words. A result without a number is about all of it.
    await review("approved in a plain answer", approved, async r => { await r.say("codex", "APPROVED: PR #1, all fine"); });
    await review("changes in other words, then approved", approved, async r => { await r.say("codex", "CHANGE FIRST: PR #1, two tests are missing"); await r.ok("PR #1", 1); });
    await review("changes without a number, then approved with one", approved, async r => { await r.say("codex", "CHANGE FIRST: one test is missing"); await r.ok("PR #1", 1); });
    await review("changes for two, then approved in general words", changes, async r => { await r.no("PR #1"); await r.no("PR #2"); await r.say("codex", "APPROVED: all good now", { kind: "review" }); await r.ok("PR #3"); });
    // CHANGE FIRST stays until the reviewer approves the same thing, or somebody ends it.
    await review("changes, then approved", approved, async r => { await r.no(); await r.ok("PR #1", 1); });
    await review("changes, then approved in a note with the commit", approved, async r => { await r.no(); await r.ok("PR #1", 1, { kind: "note" }); });
    await review("changes, then an approval of something else in words", changes, async r => { await r.no(); await r.say("codex", "APPROVED: that plan is fine"); });
    await review("changes, and no next version", dropped, async r => { await r.no(); await r.end(); });
    await review("changes, and the giver says who else approved", dropped, async r => { await r.no(); await r.end("APPROVED: by cursor instead"); });
    await review("changes, and the reviewer says that it's finished", changes, async r => { await r.no(); await r.say("codex", "That's all", { done: true, wake: false }); });
    // Two things in one request.
    await review("changes for one, the other approved", changes, async r => { await r.no("PR #1"); await r.ok("PR #2"); });
    await review("changes for both, one approved", changes, async r => { await r.no("PR #1"); await r.no("PR #2"); await r.ok("PR #2", 1); });
    await review("changes for both, the first one approved", changes, async r => { await r.no("PR #1"); await r.no("PR #2"); await r.ok("PR #1", 1); });
    await review("changes for both, both approved", approved, async r => { await r.no("PR #1"); await r.no("PR #2"); await r.ok("PR #2", 1); await r.ok("PR #1", 1); });
    await review("changes for one while it stays open, the other approved", changes, async r => { await r.no("PR #1", 0, { done: false }); await r.say("codex", "Now the second one"); await r.say("codex", "Still at it", { wake: false }); await r.ok("PR #2"); });
    await review("approved one by one while it stays open", approved, async r => { await r.no("PR #1", 0, { done: false }); await r.ok("PR #1", 1, { done: false }); await r.ok("PR #2"); });
    await review("changes for one, ended, then the other approved", approved, async r => { await r.no("PR #1"); await r.end(); await r.ok("PR #2"); });
    await review("with Windows line ends", changes, async r => { await r.no("PR #1"); await r.say("codex", `APPROVED: PR #2 at ${commits[0]}\r\nFine`, { kind: "review" }); });
    await review("one approved, then changes for the other", changes, async r => { await r.ok("PR #1"); await r.no("PR #2"); });
    // Closed without a result. What the giver writes is none, and the reviewer can still give one.
    await review("closed by the giver, who writes APPROVED", dropped, async r => { await r.end("APPROVED: PR #1 at " + commits[0]); });
    await review("closed by the giver, then approved", approved, async r => { await r.end(); await r.ok(); });
    await review("closed by the giver, then changes in a note", changes, async r => { await r.end(); await r.no("PR #1", 0, { kind: "note" }); });
    await review("closed by the giver, then a kind word", dropped, async r => { await r.end(); await r.say("codex", "APPROVED: nice idea"); });
    await review("closed by the giver with something unread, then a late approval", approved, async r => {
      await board.read("codex");
      await r.say("claude1", "Version 2", { kind: "review" });
      await r.end();
      await r.ok();
    });
    // A new version in the same request starts again.
    await review("opened again with the next version, then dropped", dropped, async r => { await r.ok(); await r.say("claude1", "Version 2", { kind: "review", done: false }); await r.end(); });
    await review("approved while the next version was on its way, then dropped", dropped, async r => {
      await board.read("codex");
      await r.say("claude1", "Version 2", { kind: "review" });
      await r.ok();
      await r.end();
    });

    await review("changes that crossed with the next version, which was then approved", approved, async r => {
      await board.read("codex");
      await r.say("claude1", "The next version is #6", { kind: "review" });
      await r.no("run sheet #5");
      await board.read("codex");
      await r.ok("run sheet #6");
    });

    await board.see();
    const { projects, now } = await request("viewer", "/api/overview");
    const [page] = view([{ id: "zone-a", name: "Zone", owner: "Alex", projects }], "Alex", now).projects;
    const shown = Object.fromEntries([
      ...page.doing.map(c => [c.title, `doing ${c.note} ${c.asked_by}`]),
      ...page.done.map(c => [c.title, `done ${c.verdict} ${c.by}`]), ...page.rounds.map(c => [c.title, `rounds ${c.verdict} ${c.by}`]),
    ]);
    delete shown["Merge it"];
    assert.deepEqual(shown, expected);
    // The page says what the result is about, so that nobody takes it for more than that.
    const about = Object.fromEntries([...page.doing, ...page.done, ...page.rounds].map(c => [c.title, c.about]));
    for (const [title, name] of [["approved", "PR #1"], ["approved one by one while it stays open", "PR #2"], ["changes for one, the other approved", "PR #1"],
      ["changes for two, then approved in general words", "PR #2"], ["taken back without a commit", null], ["changes, and no next version", null],
      ["changes that crossed with the next version, which was then approved", "run sheet #6"]]) assert.equal(about[title], name, title);
    const { tasks, steps, old } = await call("history", { id: "demo" });
    assert.deepEqual(wrongRows(tasks, steps, old), []);
  });

  test("each task keeps what has happened to it, and how it ended", async t => {
    const { create, call } = await start(t);
    const board = await create("demo");
    const give = async (title, input = {}) => (await board.post("claude1", { to: "claude2", kind: "task", title, ...input })).id;
    const say = (from, id, more = {}) => board.post(from, { to: from === "claude2" ? "claude1" : "claude2", reply_to: id, body: `${from} about ${id} ${JSON.stringify(more)}`, ...more });
    const passedOn = await give("finished, and passed on in the same post");
    const finished = await give("finished"), confirmed = await give("reported, then confirmed"), replaced = await give("replaced"), ended = await give("ended");
    await board.post("claude2", { to: "cos", kind: "task", title: "Merge it", reply_to: passedOn, done: true });
    await say("claude2", finished, { wake: false });
    await say("claude2", finished, { done: true });
    await say("claude2", confirmed);
    await say("claude1", confirmed, { done: true });
    const next = await say("claude1", replaced, { kind: "task", done: true });
    await say("cos", ended, { done: true });
    await say("claude2", next.id);
    await say("claude1", next.id, { done: false });
    const grab = (await board.post("claude1", { to: "any", title: "for any" })).id;
    let { claim_epoch } = await board.act("codex", grab, "claim");
    await board.act("codex", grab, "release", { claim_epoch, reason: "no access" });
    await board.act("cursor", grab, "claim", { lease_seconds: 30 });
    await call("elapse", { id: "demo", ms: 31_000 });
    ({ claim_epoch } = await board.act("codex", grab, "claim"));
    await board.act("codex", grab, "claim");
    await board.act("codex", grab, "complete", { claim_epoch, result: "ok" });

    const { tasks, steps, old } = await call("history", { id: "demo" });
    const story = id => steps.filter(s => s.task === id).map(s => s.what + " " + s.seat);
    assert.deepEqual(story(finished), ["given claude1", "finished claude2"]);
    assert.deepEqual(story(passedOn), ["given claude1", "finished claude2"]);
    assert.deepEqual(story(confirmed), ["given claude1", "reported claude2", "finished claude1"]);
    assert.deepEqual(story(replaced), ["given claude1", "replaced claude1"]);
    assert.deepEqual(story(ended), ["given claude1", "ended cos"]);
    assert.deepEqual(story(next.id), ["given claude1", "reported claude2", "resumed claude1"]);
    assert.deepEqual(story(grab), ["given claude1", "claimed codex", "released codex", "claimed cursor", "expired cursor", "claimed codex", "finished codex"]);
    assert.equal(steps.find(s => s.what === "released").note, "no access");
    assert.deepEqual(wrongRows(tasks, steps, old), []);
    assert.deepEqual(Object.fromEntries((await board.see()).finished.map(p => [p.id, p.how])),
      { [passedOn]: "finished", [finished]: "finished", [confirmed]: "finished", [replaced]: "replaced", [ended]: "ended", [grab]: "finished" });
  });

  test("the same post sent again with another word on done works for a task, too, and takes along what was said about it", async t => {
    const { create, call } = await start(t);
    const board = await create("demo");
    const work = await board.post("claude1", { to: "claude2", kind: "task", title: "Build it" });
    await board.read("claude2");
    // The report is a task itself. Instead of the short reply that the hint asks for, the agent can also repeat it.
    const report = { to: "claude1", kind: "task", title: "It's built, please land it", reply_to: work.id };
    const { id, task } = await board.post("claude2", report);
    assert.ok(task.hint);
    const again = await board.post("claude2", { ...report, done: true }, 200);
    assert.deepEqual([again.id, again.task], [id, { id: work.id, status: "done" }]);
    assert.deepEqual((await board.post("claude2", { ...report, done: true }, 200)).task.status, "done");
    // A task becomes a part of another one, after somebody has already answered it.
    const first = await board.post("claude1", { to: "codex", kind: "task", title: "First" });
    await board.read("codex");
    await board.post("codex", { to: "claude1", reply_to: first.id });
    const next = { to: "codex", kind: "task", title: "Next", reply_to: first.id };
    const second = await board.post("claude1", next);
    await board.read("codex");
    const onIt = await board.post("codex", { to: "claude1", reply_to: second.id, wake: false, body: "On it" });
    assert.equal(onIt.task.id, second.id);
    assert.deepEqual((await board.post("claude1", { ...next, done: false }, 200)).added_to, { id: first.id, title: "First" });
    assert.deepEqual((await board.post("codex", { to: "claude1", reply_to: onIt.id, done: true, body: "Both done" })).task, { id: first.id, status: "done" });
    const { tasks, steps, old } = await call("history", { id: "demo" });
    // Nothing that has happened to it is deleted. But it isn't a task anymore.
    const story = () => steps.filter(s => s.task === second.id).map(s => s.what + " " + s.post_id);
    assert.deepEqual([story(), wrongRows(tasks, steps, old)], [["given " + second.id, "merged " + first.id], []]);
    const seen = await board.see();
    assert.ok(![...seen.open, ...seen.finished].some(p => p.id === second.id));
    // And back again.
    assert.equal((await board.post("claude1", { ...next, done: true }, 200)).added_to, undefined);
    assert.ok(ids((await board.see()).open).includes(second.id));
    const later = await call("history", { id: "demo" });
    assert.deepEqual(wrongRows(later.tasks, later.steps, later.old), []);
  });

  test("a task for any is always on offer and on the page, also as an answer to a closed question about another one", async t => {
    const { request, create } = await start(t);
    const board = await create("demo");
    const first = await board.post("codex", { to: "any", title: "First" });
    const question = await board.post("codex", { to: "operator", title: "Which one?", reply_to: first.id });
    const second = await board.post("codex", { to: "any", title: "Second", reply_to: question.id, done: true });
    const third = await board.post("codex", { to: "any", title: "Third", reply_to: second.id });
    const all = [first.id, second.id, third.id];
    assert.deepEqual(ids((await board.see()).open).reverse(), all);
    assert.deepEqual((await request("poller", "/api/poll")).open_grab_offers.map(w => w.post_id), all);
    for (const id of all) assert.equal((await board.act("claude2", id, "claim")).renewed, false);
    // Also if its first words end a review.
    const review = await board.post("claude1", { to: "codex", kind: "review", title: "Review it" });
    await board.read("codex");
    const fix = await board.post("codex", { to: "any", kind: "task", title: "Who can fix it?", reply_to: review.id, body: "CHANGE FIRST: PR #7" });
    assert.equal((await board.act("claude2", fix.id, "claim")).renewed, false);
    assert.equal((await board.see()).finished.find(p => p.id === review.id).verdict, "change_first");
  });

  test("a job that became a part of an open task says so, and a new one doesn't", async t => {
    const { create } = await start(t);
    const board = await create("demo");
    const job = { to: "claude2", kind: "task" };
    const { id, ...first } = await board.post("claude1", { ...job, title: "Build it" });
    assert.equal(first.added_to, undefined);
    const second = await board.post("claude1", { ...job, title: "And write a story about it", reply_to: id });
    assert.deepEqual([second.added_to, second.task], [{ id, title: "Build it" }, { id, status: "open" }]);
    // Sent again with the word that was missing, it's a task of its own.
    const again = await board.post("claude1", { ...job, title: "And write a story about it", reply_to: id, done: true }, 200);
    assert.deepEqual([again.id, again.added_to, again.task], [second.id, undefined, { id, status: "done" }]);
    // Neither is an answer, a note, or a job for somebody else.
    const untitled = await board.post("claude1", { to: "codex", kind: "review" });
    assert.equal((await board.post("claude1", { to: "cursor", kind: "task", reply_to: untitled.id })).added_to, undefined);
    assert.equal((await board.post("claude1", { to: "codex", reply_to: untitled.id })).added_to, undefined);
    assert.deepEqual((await board.post("claude1", { to: "codex", kind: "task", reply_to: untitled.id })).added_to, { id: untitled.id, title: null });
    await board.read("codex");
    assert.equal((await board.post("codex", { to: "claude1", kind: "review", reply_to: untitled.id })).added_to, undefined);
    assert.equal((await board.post("claude1", { to: "codex", kind: "task", title: "The next one", reply_to: untitled.id })).added_to, undefined);
  });

  test("each agent shows since when mail has been waiting that should have woken it", async t => {
    const { create, call, request } = await start(t);
    const board = await create("demo");
    const waiting = async () => Object.fromEntries((await board.see()).agents.map(a => [a.agent_id, a.unread_since]).filter(([, since]) => since !== null));
    await board.post("claude1", { to: "all", body: "News that can wait" });
    assert.deepEqual(await waiting(), {});
    const quiet = await board.post("claude1", { to: "codex", body: "quiet", wake: false });
    assert.deepEqual(await waiting(), { codex: quiet.created_at + 15 * 60_000 });
    const first = await board.post("claude1", { to: "codex", body: "first" });
    await sleep(5);
    await board.post("claude1", { to: "codex", body: "second" });
    assert.deepEqual(await waiting(), { codex: first.created_at });
    await sleep(5);
    // Everyone has to know this one, except for its author.
    const { created_at } = await board.post("claude1", { to: "all", body: "Stop", wake: true });
    assert.deepEqual(await waiting(), { claude2: created_at, codex: first.created_at, cos: created_at, cursor: created_at });
    for (const seat of ["codex", "cos"]) await board.read(seat);
    assert.deepEqual(await waiting(), { claude2: created_at, cursor: created_at });

    // For a few minutes after an update, a busy board can still run the version before.
    const seen = await board.see();
    const older = { ...seen, agents: seen.agents.map(({ unread_since, ...agent }) => agent) };
    await call("report", { args: [await call("address", { id: "demo" }), { revision: 1e6, newest: 1e6 }, older] });
    assert.deepEqual((await request("viewer", "/api/overview")).projects[0].overview, older);
  });

  test("what a later version has added breaks nothing here, unless it says that this version is too old", async t => {
    const { request, create, call } = await start(t);
    const board = await create("demo");
    const exec = text => call("exec", { id: "demo", text });
    const question = await board.post("codex", { to: "operator", title: "Which one?" });
    const planned = await board.post("claude1", { to: "claude2", kind: "task", title: "Planned" });
    const moved = await board.post("claude1", { to: "any", title: "Moved" });
    const odd = await board.post("claude1", { to: "claude2", kind: "task", title: "Odd" });
    await board.post("claude2", { to: "claude1", reply_to: odd.id, done: true });
    // One more column in every table, work that nobody has been told about, a task that has moved, and an unknown word.
    await exec(["posts", "tasks", "steps", "offers", "agents", "reads"].map(table => `ALTER TABLE ${table} ADD COLUMN later TEXT;`).join("\n"));
    await exec(`UPDATE tasks SET holder = NULL, told_in = NULL WHERE id = ${planned.id}; UPDATE tasks SET holder = 'cursor' WHERE id = ${moved.id};
      UPDATE tasks SET closed_how = 'moved', verdict = 'maybe' WHERE id = ${odd.id}`);
    const next = await board.post("claude1", { to: "any", title: "Next" });
    await board.act("claude2", next.id, "claim");
    assert.equal((await board.act("codex", moved.id, "claim", {}, 409)).error, "not_open_grab");
    const seen = await board.see();
    assert.deepEqual([ids(seen.questions), ids(seen.open), seen.open_total], [[question.id], [next.id, moved.id], 2]);
    assert.deepEqual(seen.finished.map(p => [p.id, p.how, p.verdict]), [[odd.id, null, null]]);

    await create("other");
    // It can also have renamed what this one reads.
    await exec("INSERT INTO settings VALUES ('needs', '2'); ALTER TABLE tasks RENAME COLUMN news_at TO changed_at; ALTER TABLE agents RENAME COLUMN agent_id TO seat; ALTER TABLE posts RENAME COLUMN author TO seat");
    await sleep(13_000); // Then Cloudflare has removed the board from memory, and it starts again.
    const stopped = { error: "newer_structure" };
    for (const [path, body, role = "claude1"] of [["posts"], ["posts?post_id=1"], ["posts?post_ids=1"], ["agents"], ["posts", { to: "codex", body: "text" }],
      ["agents", { harness: "claude", session_id: "session_b" }], ["agents/heartbeat", { status: "idle" }], [`posts/${next.id}/claim`, {}],
      [`posts/${next.id}/complete`, { claim_epoch: 1 }], [`posts/${next.id}/release`, { claim_epoch: 1 }], [`posts/${next.id}/force-release`, {}, "admin"]]) {
      assert.deepEqual(await request(role, "/api/projects/demo/" + path, body, 503), stopped, path);
    }
    assert.deepEqual((await request("claude1", "/api/projects/other/posts")).posts, []);
    assert.deepEqual((await call("poll", { ask: true })).failed_projects, ["demo"]);
    // Whoever doesn't want it anymore can still delete it.
    const address = await call("address", { id: "demo" });
    await request("admin", "/api/projects/demo/archive", {});
    await request("admin", "/api/projects/demo?confirm=demo", undefined, 200, "DELETE");
    const left = await call("erased", { id: address });
    assert.deepEqual([left.tasks, left.steps, left.old], [[], [], []]);
  });

  test("tasks from an older version keep everything that it noted, and what's finished here stays finished", async t => {
    const { create, call, request } = await start(t);
    const board = await create("demo");
    const commit = "a".repeat(40);
    const give = async (title, input = {}) => (await board.post("claude1", { to: "codex", kind: "task", title, ...input })).id;
    const all = {};
    for (const title of ["open", "answered", "finished", "replaced", "closed by cos", "approved", "approved by the giver"]) all[title] = await give(title, title.startsWith("approved") ? { kind: "review" } : {});
    const before = async (id, status, closed_by, body, more = {}) => {
      const { id: post } = await board.post(closed_by ?? "codex", { to: "claude1", body, wake: false });
      await call("exec", { id: "demo", text: `UPDATE posts SET status = '${status}', completed_by = ${closed_by ? `'${closed_by}'` : "NULL"}, closed_in = ${closed_by ? post : "NULL"} WHERE id = ${id};
        UPDATE posts SET task = ${more.task ?? id} WHERE id = ${post}` });
      return post;
    };
    // As the older version would have written it down: only in posts, and with its index.
    await before(all.answered, "answered", null, "I can't");
    const end = await before(all.finished, "done", "codex", "It's built");
    const instead = await before(all.replaced, "done", "claude1", "Do this instead", { task: 0 });
    await before(all["closed by cos"], "done", "cos", "Closing it");
    const approval = await before(all.approved, "done", "codex", `APPROVED: PR #7 at ${commit}`);
    await before(all["approved by the giver"], "done", "claude1", "APPROVED: by cursor");
    await call("exec", { id: "demo", text: 'DELETE FROM steps; DELETE FROM tasks; DELETE FROM settings WHERE key = \'structure\'; CREATE INDEX by_status ON posts ("to", status, lease_expires_at)' });
    await sleep(13_000); // Cloudflare removes the board from memory, and it starts again.
    await board.beat("claude1", "idle");

    const seen = await board.see(), { tasks, steps, old } = await call("history", { id: "demo" });
    assert.deepEqual(wrongRows(tasks, steps, old), []);
    const story = title => steps.filter(s => s.task === all[title]).map(s => `${s.what} ${s.seat} ${s.post_id}`);
    assert.deepEqual(story("answered"), [`given claude1 ${all.answered}`, "reported codex null"]);
    assert.deepEqual(story("finished")[1], `finished codex ${end}`);
    assert.deepEqual(Object.fromEntries(seen.finished.map(p => [p.title, [p.how, p.verdict]])), {
      "finished": ["finished", null], "replaced": ["replaced", null], "closed by cos": [null, null], "approved": ["finished", "approved"], "approved by the giver": [null, null],
    });
    assert.deepEqual(steps.filter(s => s.what === "approved").map(s => [s.post_id, s.about, s.revision]), [[approval, "PR #7", commit]]);
    assert.deepEqual((await request("admin", "/api/projects/demo/posts?ack=false")).posts.filter(p => p.completed_by).map(p => [p.id, p.completed_by]),
      [[all.finished, "codex"], [all.replaced, "claude1"], [all["closed by cos"], "cos"], [all.approved, "codex"], [all["approved by the giver"], "claude1"]]);

    // The older version runs again for a while. It finds everything as it is, finishes one task and opens another one.
    await board.post("codex", { to: "claude1", reply_to: all.open, done: true });
    // Another one has become a part of a task here, and it's one of its own there. With the next one, it's the other way round.
    const first = await give("first"), part = { to: "codex", kind: "task", title: "a part here, a task there", reply_to: first, body: "One more" };
    const there = (await board.post("claude1", { ...part, done: true })).id;
    await board.post("claude1", { ...part, done: false }, 200);
    const here = await give("a task here, a part there");
    const now = Date.now() + 1000, opened = all["closed by cos"];
    await call("exec", { id: "demo", text: `UPDATE posts SET status = 'done', completed_by = 'codex', closed_in = ${end}, updated_at = ${now} WHERE id = ${all.answered};
      UPDATE posts SET status = 'open', completed_by = NULL, closed_in = NULL, updated_at = ${now} WHERE id = ${opened};
      UPDATE posts SET task = 0 WHERE id = ${there}; UPDATE posts SET task = ${first} WHERE id = ${here}; CREATE INDEX by_status ON posts ("to", status, lease_expires_at)` });
    await sleep(13_000);
    await board.beat("claude1", "idle");
    const later = await board.see(), again = Object.fromEntries(later.finished.map(p => [p.title, p.verdict ?? p.how]));
    assert.deepEqual([again.open, again.approved, again.answered, ids(later.open)], ["finished", "approved", "finished", [instead, opened, first, there].sort((a, b) => b - a)]);
    const history = await call("history", { id: "demo" });
    assert.deepEqual(wrongRows(history.tasks, history.steps, history.old), []);
    const what = id => history.steps.filter(s => s.task === id).map(s => s.what);
    assert.deepEqual([what(opened), what(there), what(here)], [["given", "closed", "reopened"], ["given", "merged", "reopened"], ["given", "merged"]]);
    // Whoever answers it finishes the one that it belongs to.
    await board.read("codex");
    assert.deepEqual((await board.post("codex", { to: "claude1", reply_to: here, done: true })).task, { id: first, status: "done" });
  });

  test("if a post can't be saved completely, nothing of it is there, and sending it again works", async t => {
    const { create, call } = await start(t);
    const board = await create("demo");
    const task = { to: "claude2", kind: "task", title: "Build it" };
    const fail = () => call("exec", { id: "demo", text: "CREATE TRIGGER fail BEFORE INSERT ON steps BEGIN SELECT RAISE(ABORT, 'full'); END" });
    const repair = () => call("exec", { id: "demo", text: "DROP TRIGGER fail" });
    await fail();
    await board.post("claude1", task, 500);
    await repair();
    const { id, duplicate } = await board.post("claude1", task);
    assert.deepEqual([id, duplicate], [1, undefined]);
    const end = { to: "claude1", reply_to: id, done: true };
    await board.read("claude2");
    await fail();
    await board.post("claude2", end, 500);
    await repair();
    assert.deepEqual((await board.post("claude2", end)).task, { id, status: "done" });
    const { tasks, steps, old } = await call("history", { id: "demo" });
    assert.deepEqual([steps.map(s => s.what), wrongRows(tasks, steps, old)], [["given", "finished"], []]);
  });

  test("deleting a project leaves nothing behind, also not what a newer version has added", async t => {
    const { request, create, call } = await start(t);
    const board = await create("demo");
    const { id } = await board.post("claude1", { to: "any", title: "First" });
    await board.post("codex", { to: "claude1", reply_to: id });
    const address = await call("address", { id: "demo" });
    const before = await call("tables", { id: address });
    await call("exec", { id: "demo", text: `
      CREATE TABLE "later ""one""" (post_id INTEGER NOT NULL REFERENCES posts(id), title TEXT);
      CREATE TABLE last (id INTEGER PRIMARY KEY, post_id INTEGER REFERENCES posts(id));
      INSERT INTO "later ""one""" VALUES (${id}, 'secret');
      INSERT INTO last VALUES (1, ${id});
    ` });
    assert.equal((await call("tables", { id: address })).length, before.length + 2);
    await request("admin", "/api/projects/demo/archive", {});
    await request("admin", "/api/projects/demo?confirm=demo", undefined, 200, "DELETE");
    // Empty tables are left, and the mark that keeps the old address closed.
    assert.deepEqual(await call("tables", { id: address }), before);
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
    const { hint, ...answered } = answer.task;
    assert.deepEqual(answered, { id, status: "answered" });
    assert.match(hint, /reply to it once more with done: true and wake: false/);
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
    assert.deepEqual([first.task.id, first.task.status], [id, "answered"]);
    assert.ok(first.task.hint);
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
    await call("exec", { id: "demo", text: "UPDATE tasks SET status = 'done' WHERE id = " + id });
    await board.reports();
    await call("poll", { ask: true });
    assert.equal(await board.reports(), 0);
  });

  test("each agent has a line, also cos without a registration, and a status has its real start", async t => {
    const { create, call } = await start(t);
    const board = await create("demo", ["claude1", "codex"]);
    const line = async agent => (await board.see()).agents.find(a => a.agent_id === agent);
    assert.deepEqual(await line("cos"), { agent_id: "cos", status: null, since: null, heartbeat_at: null, acted_at: null, unread_since: null });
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
