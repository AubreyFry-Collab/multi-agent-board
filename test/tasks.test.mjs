import assert from "node:assert/strict";
import { test } from "node:test";
import { lastWord, place, resultIn } from "../src/tasks.ts";
import { localWorker } from "./worker.mjs";

// Replays posts by the rules alone. Each post has an ID, author, recipient, kind and reply_to, as on the
// board. Returns every task with the statuses that it went through.
function replay(posts) {
  const stored = new Map(), history = {};
  for (const [id, author, to, kind, reply_to, more = {}] of posts) {
    const parent = stored.get(reply_to);
    const taskOf = post => post && post.task !== null ? stored.get(post.task || post.id) : undefined;
    const card = taskOf(parent);
    let about = card;
    while (about?.to === "operator") about = taskOf(stored.get(about.reply_to));
    const placed = place({ author, to, kind, reply_to, body: "text", ...more }, card, about);
    if (placed.refused) { history[id] = placed.refused; continue; }
    stored.set(id, { id, author, to, kind, reply_to, task: placed.task, status: "open", claimed_by: more.claimed_by });
    if (placed.task === 0) history[id] = [];
    if (placed.change) {
      card.status = placed.change;
      history[card.id].push(`${id} ${placed.change}`);
    }
  }
  return { history, belongs: Object.fromEntries([...stored].map(([id, { task }]) => [id, task])) };
}
const quiet = { wake: false };

test("two busy days give the tasks and statuses that a person would expect", () => {
  // Modelled on real posts. The IDs, texts and pull requests are made up.
  const { history, belongs } = replay([
    [1, "claude1", "claude2", "task"],
    [2, "claude1", "claude2", "task", 1],
    [3, "claude2", "claude1", "status", 2, quiet],
    [4, "claude2", "codex", "review"],
    [5, "claude2", "cursor", "review"],
    [6, "cursor", "claude2", "review", 5, { body: "CHANGE FIRST: PR #7 at abc1234\n\nTwo tests are missing." }],
    [7, "codex", "claude2", "review", 4, { body: "CHANGE FIRST: PR #7 at abc1234\n\nIt can fail halfway." }],
    [8, "claude1", "claude2", "task", 3],
    [9, "claude2", "codex", "review", 7],
    [10, "claude2", "cursor", "review", 6],
    [11, "claude2", "claude1", "status", 8, quiet],
    [12, "cursor", "claude2", "review", 10, { body: "APPROVED: PR #7 at def5678" }],
    [13, "codex", "claude2", "review", 9, { body: "CHANGE FIRST: PR #7 at def5678" }],
    [14, "claude1", "claude2", "task", 8],
    [15, "claude1", "claude2", "task", 11],
    [16, "claude1", "claude2", "status", 15, quiet],
    [17, "claude1", "cos", "task"],
    [18, "claude2", "claude1", "status", 16, quiet],
    [19, "cos", "claude1", "status", 17],
    [20, "cos", "claude1", "status", 17],
    [21, "claude2", "claude1", "status", 8],
    // After an answer, the next request is a new task, although it's a reply to the last one.
    [22, "claude1", "cos", "task", 20],
    [23, "claude1", "claude2", "review", 21],
  ]);
  assert.deepEqual(history, {
    1: ["2 open", "3 open", "8 open", "11 open", "14 open", "15 open", "18 open", "21 answered"],
    4: ["7 done"], 5: ["6 done"], 9: ["13 done"], 10: ["12 done"],
    17: ["19 answered", "20 answered"], 22: [], 23: [],
  });
  for (const id of [2, 3, 8, 11, 14, 15, 16, 18, 21]) assert.equal(belongs[id], 1);
});

test("a verdict is never a task, whatever kind it has and whomever it's for", () => {
  const task = [1, "claude2", "codex", "review"];
  for (const body of ["APPROVED: PR #7 at abc1234", "CHANGE FIRST: run sheet #3 at def5678", "\n APPROVED: PR #1"]) {
    for (const kind of ["review", "task", "run_sheet", "note", "status"]) {
      // The reviewer can also send it to the one who asked for the review on somebody's behalf.
      for (const to of ["claude2", "claude1"]) {
        assert.deepEqual(replay([task, [2, "codex", to, kind, 1, { body }]]).history, { 1: ["2 done"] }, `${kind} to ${to}`);
      }
      // Without a reply, nobody knows which review it closes. But it still asks for nothing.
      assert.deepEqual(replay([task, [2, "codex", "claude2", kind, undefined, { body }]]).history, { 1: [] });
    }
  }
  // Only the fixed first line counts.
  assert.deepEqual(replay([[1, "claude1", "codex", "task", undefined, { body: "Please look at what APPROVED: means" }]]).history, { 1: [] });
  // A review without the fixed line is an answer, too, if the reviewer sends it as a review.
  assert.deepEqual(replay([task, [2, "codex", "claude2", "review", 1]]).history, { 1: ["2 done"] });
  // To a third agent, it passes a part of the work on.
  assert.deepEqual(replay([task, [2, "codex", "cursor", "review", 1], [3, "cursor", "codex", "review", 2]]).history, { 1: [], 2: ["3 done"] });
  // A run sheet gets the same verdict. After it, the corrected sheet is a new one.
  assert.deepEqual(replay([
    [1, "claude2", "codex", "run_sheet"], [2, "codex", "claude2", "review", 1, { body: "CHANGE FIRST: run sheet #1" }],
    [3, "claude2", "codex", "run_sheet", 2], [4, "codex", "claude2", "note", 3, { body: "APPROVED: run sheet #3" }],
  ]).history, { 1: ["2 done"], 3: ["4 done"] });
  // Another task can be more than the review in it.
  assert.deepEqual(replay([[1, "claude1", "codex", "task"], [2, "codex", "claude1", "review", 1, { body: "APPROVED: PR #1" }]]).history, { 1: ["2 answered"] });
});

test("a review shows what its reviewer said last, and about what", () => {
  for (const [results, expected] of [
    [["APPROVED: PR #7 at abc1234"], "approved PR #7"],
    [["CHANGE FIRST: PR #7 at abc1234", "APPROVED: PR #7 at def5678"], "approved PR #7"],
    [["APPROVED: PR #7 at abc1234", "CHANGE FIRST: PR #7 at abc1234"], "change_first PR #7"],
    [["APPROVED: PRs #1 and #2 at abc1234"], "approved PRs #1, #2"],
    [["APPROVED: PR #1 at abc1234", "APPROVED: PR #2 at abc1234"], "approved PR #2"],
    [["CHANGE FIRST: the design at abc1234", "APPROVED: the design at def5678"], "approved null"],
    // An objection to something with a name needs an approval that names it in the same way.
    [["CHANGE FIRST: PR #1 at abc1234", "APPROVED: PR #2 at abc1234"], "change_first PR #1"],
    [["CHANGE FIRST: PR #7 at abc1234", "APPROVED: run sheet #7 at abc1234"], "change_first PR #7"],
    [["CHANGE FIRST: PR #7 at abc1234", "APPROVED: #7 at def5678"], "change_first PR #7"],
    [["CHANGE FIRST: PR #1", "CHANGE FIRST: PR #2", "APPROVED: PR #2"], "change_first PR #1"],
    [["CHANGE FIRST: PR #1", "CHANGE FIRST: PR #2", "APPROVED: PR #2", "APPROVED: PR #1"], "approved PR #1"],
    [["CHANGE FIRST: PR #1", "APPROVED: both are fine now"], "change_first PR #1"],
    [["CHANGE FIRST: PR #10 at abc1234", "APPROVED: design tables at def5678"], "change_first PR #10"],
    // One that names nothing is settled by the next approval.
    [["CHANGE FIRST: one test is missing", "APPROVED: PR #7 at abc1234"], "approved PR #7"],
  ]) {
    const { what, about } = lastWord(results.map(body => resultIn({ kind: "review", body })));
    assert.equal(`${what} ${about}`, expected, results.join(" | "));
  }
});

test("done closes and opens a task, for the giver, the holder, claude1 and cos, and for nobody else", () => {
  const task = [1, "codex", "claude2", "task"];
  for (const who of ["codex", "claude2", "claude1", "cos"]) {
    const { history } = replay([task, [2, who, "cursor", "note", 1, { done: true, ...quiet }], [3, who, "cursor", "note", 2, { done: false }]]);
    assert.deepEqual(history[1], ["2 done", "3 open"], who);
  }
  for (const done of [true, false]) {
    assert.deepEqual(replay([task, [2, "cursor", "codex", "note", 1, { done }]]).history, { 1: [], 2: "not_your_task" });
  }
  // Without a task, there's nothing to close. The post still counts.
  assert.deepEqual(replay([[1, "codex", "claude2", "note"], [2, "claude2", "codex", "note", 1, { done: true }]]).history, {});
  // done: false keeps a review open, although the answer looks like a verdict.
  assert.deepEqual(replay([[1, "codex", "claude2", "review"], [2, "claude2", "codex", "review", 1, { done: false }]]).history, { 1: ["2 open"] });
});

test("an answer isn't the end, and a finished task stays finished until somebody says otherwise", () => {
  const { history } = replay([
    [1, "claude1", "claude2", "task"],
    [2, "claude2", "claude1", "note", 1],
    [3, "claude2", "claude1", "note", 1, quiet],
    [4, "claude2", "claude1", "status", 1, { done: true }],
    [5, "claude2", "claude1", "note", 1],
    [6, "claude1", "claude2", "note", 1],
    [7, "claude1", "claude2", "task", 1],
  ]);
  assert.deepEqual(history, { 1: ["2 answered", "3 open", "4 done"], 7: [] });
  // A note to a third agent isn't an answer.
  assert.deepEqual(replay([[1, "claude1", "claude2", "task"], [2, "claude2", "codex", "note", 1]]).history, { 1: [] });
});

test("only the giver adds to a task, and a replacement closes one and opens the other in one post", () => {
  const task = [1, "claude1", "claude2", "task"];
  assert.deepEqual(replay([task, [2, "claude1", "claude2", "review", 1]]).history, { 1: ["2 open"] });
  assert.deepEqual(replay([task, [2, "codex", "claude2", "task", 1]]).history, { 1: [], 2: [] });
  assert.deepEqual(replay([task, [2, "claude1", "codex", "task", 1]]).history, { 1: [], 2: [] });
  assert.deepEqual(replay([task, [2, "claude1", "claude2", "task", 1, { done: true }]]).history, { 1: ["2 done"], 2: [] });
  assert.deepEqual(replay([task, [2, "claude1", "codex", "task", 1, { done: true }]]).history, { 1: ["2 done"], 2: [] });
});

test("only an explicit done on the question itself closes it, from the asker, claude1 or cos", () => {
  const question = [1, "codex", "operator", "note"];
  const reply = (author, kind = "note", to = "all", more = {}) => replay([question, [2, author, to, kind, 1, more]]).history;
  for (const author of ["codex", "claude1", "claude2", "cos", "cursor"]) {
    assert.deepEqual(reply(author), { 1: [] }, "a comment by " + author);
    assert.deepEqual(reply(author, "review", "all", { body: "APPROVED: PR #1 at abc" }), { 1: [] }, "a verdict by " + author);
  }
  for (const author of ["codex", "claude1", "cos"]) {
    assert.deepEqual(reply(author, "note", "all", { done: true }), { 1: ["2 done"] });
    // The post that passes the answer on is a task for the next agent as well.
    assert.deepEqual(reply(author, "task", "cursor", { done: true }), { 1: ["2 done"], 2: [] });
  }
  for (const author of ["claude2", "cursor"]) assert.deepEqual(reply(author, "note", "all", { done: true }), { 1: [], 2: "not_your_task" });
  // A comment in between doesn't count as the question.
  assert.deepEqual(replay([question, [2, "claude2", "codex", "note", 1], [3, "codex", "all", "note", 2, { done: true }]]).history, { 1: [] });
  // A second question is a card of its own.
  assert.deepEqual(replay([question, [2, "codex", "operator", "note", 1]]).history, { 1: [], 2: [] });
  assert.deepEqual(replay([question, [2, "codex", "all", "note", 1, { done: true }], [3, "codex", "all", "note", 1, { done: false }]]).history, { 1: ["2 done", "3 open"] });
});

test("after the operator's answer, the talk goes on in the task that the question was about", () => {
  const asked = [[1, "claude1", "claude2", "task"], [2, "claude2", "operator", "note", 1]];
  const finish = id => [[4, "claude2", "claude1", "note", id, { done: true }]];
  for (const kind of ["note", "task"]) {
    assert.deepEqual(replay([...asked, [3, "claude1", "claude2", kind, 2, { done: true }], ...finish(3)]).history, { 1: ["4 done"], 2: ["3 done"] }, kind);
  }
  // Also if the agent has told the giver about the question, but not if its task is finished.
  assert.deepEqual(replay([...asked, [5, "claude2", "claude1", "note", 1], [3, "claude1", "claude2", "task", 2, { done: true }], ...finish(3)]).history,
    { 1: ["5 answered", "4 done"], 2: ["3 done"] });
  assert.deepEqual(replay([...asked, [5, "claude2", "claude1", "note", 1, { done: true }], [3, "claude1", "claude2", "task", 2, { done: true }]]).history,
    { 1: ["5 done"], 2: ["3 done"], 3: [] });
  // Also with a second question about the first one.
  assert.deepEqual(replay([...asked, [5, "claude2", "operator", "note", 2], [6, "cos", "claude2", "note", 5, { done: true }], ...finish(6)]).history,
    { 1: ["4 done"], 2: [], 5: ["6 done"] });
  // While the question is open, a comment belongs to it. So done can't hit the task by accident.
  assert.deepEqual(replay([...asked, [3, "cos", "claude1", "note", 2], [4, "claude1", "claude2", "note", 3, { done: true }]]).history, { 1: [], 2: [] });
  // Work for somebody else is a task of its own.
  assert.deepEqual(replay([...asked, [3, "claude1", "cursor", "task", 2, { done: true }]]).history, { 1: [], 2: ["3 done"], 3: [] });
});

test("a task for any keeps its claims, and posts to all or without a task are none", () => {
  const grab = [1, "claude1", "any", "note"];
  assert.deepEqual(replay([grab, [2, "codex", "claude1", "status", 1]]).history, { 1: [] });
  // The result of a review that was open to all asks for nothing.
  const review = [1, "claude1", "any", "review", undefined, { claimed_by: "codex" }];
  assert.deepEqual(replay([review, [2, "codex", "claude1", "review", 1]]).history, { 1: [] });
  assert.deepEqual(replay([review, [2, "cursor", "claude1", "review", 1]]).history, { 1: [], 2: [] });
  for (const done of [true, false]) assert.deepEqual(replay([grab, [2, "claude1", "all", "note", 1, { done }]]).history, { 1: [], 2: "use_board_complete" });
  assert.deepEqual(replay([[1, "claude1", "all", "task"], [2, "claude1", "codex", "note"], [3, "claude1", "codex", "status"], [4, "claude1", "all", "plan"]]).history, {});
});

test("the board refuses what would mislead, stores nothing then, and names the task in every answer", async t => {
  const request = await localWorker(fn => t.after(fn));
  await request("admin", "/api/projects", { project_id: "demo" }, 201);
  const path = "/api/projects/demo/posts";
  const post = (from, input, status = 201) => request(from, path, { body: "text", ...input }, status);
  await request("claude2", "/api/projects/demo/agents", { harness: "claude", session_id: "session_two" });
  const task = await post("claude1", { to: "claude2", kind: "task", title: "Build it" });
  const question = await post("claude2", { to: "operator", title: "Which one?" });
  const grab = await post("claude1", { to: "any" });
  for (const [from, input, status, code] of [
    ["cursor", { to: "claude1", reply_to: task.id, done: true }, 409, "not_your_task"],
    ["cursor", { to: "all", reply_to: question.id, done: true }, 409, "not_your_task"],
    ["claude1", { to: "all", reply_to: grab.id, done: true }, 409, "use_board_complete"],
    ["claude1", { to: "all", done: true }, 400, "done_needs_reply_to"],
    ["claude1", { to: "all", reply_to: 99, done: true }, 404, "reply_not_found"],
    ["claude1", { to: "operator" }, 400, "question_needs_title"],
    ["claude1", { to: "operator", title: " \n" }, 400, "question_needs_title"],
    ["claude1", { to: "operator", title: "Now!", wake: true }, 400, "wake_not_allowed_for_operator"],
    ["claude1", { to: "codex", kind: "plan" }, 400, "plan_is_a_quiet_post_to_all"],
    ["claude1", { to: "all", kind: "plan", wake: true }, 400, "plan_is_a_quiet_post_to_all"],
    ["claude1", { to: "some body" }, 400, "invalid_arguments"],
    ["claude1", { to: "somebody" }, 404, "unknown_recipient"],
  ]) assert.deepEqual(await post(from, input, status), { error: code });
  assert.equal((await request("admin", path)).posts.length, 3);
  // A question wakes nobody, and it has no recipient that could be registered.
  const { targeted } = await request("poller", "/api/poll");
  assert.deepEqual(targeted.map(w => [w.agent_id, w.max_post_seq]), [["claude2", task.id]]);
  assert.equal(question.recipient_registered, undefined);

  // The three new columns aren't part of what agents see.
  const answer = await post("claude2", { to: "claude1", reply_to: task.id });
  const { hint, ...answered } = answer.task;
  assert.deepEqual([answered, answer.status], [{ id: task.id, status: "answered" }, "open"]);
  // The author can still say that this finishes it, without a second wake (see the end).
  assert.match(hint, /reply to it once more with done: true and wake: false/);
  const known = ["author", "body", "claim_epoch", "claimed_by", "completed_by", "created_at", "id", "kind", "lease_expires_at",
    "release_reason", "reply_to", "result", "rotation", "status", "title", "to", "updated_at"];
  for (const seen of (await request("admin", path)).posts) assert.deepEqual(Object.keys(seen).sort(), known);
  const heartbeat = status => request("claude2", "/api/projects/demo/agents/heartbeat", { status });
  assert.equal((await heartbeat("busy")).open_tasks, undefined);
  assert.deepEqual((await heartbeat("idle")).open_tasks, [
    { id: question.id, to: "operator", title: "Which one?", status: "open" },
    { id: task.id, to: "claude2", title: "Build it", status: "answered" },
  ]);
  // The same answer again, now with the missing word.
  const corrected = await post("claude2", { to: "claude1", reply_to: task.id, done: true }, 200);
  assert.deepEqual([corrected.id, corrected.task.status], [answer.id, "done"]);
  await post("claude1", { to: "all", reply_to: question.id, done: true });
  assert.equal((await heartbeat("idle")).open_tasks, undefined);
});

test("posts can cross, and a reminder names first what nobody has answered", async t => {
  const request = await localWorker(fn => t.after(fn));
  await request("admin", "/api/projects", { project_id: "demo" }, 201);
  const path = "/api/projects/demo";
  const post = (from, input) => request(from, path + "/posts", { body: "text " + input.title, ...input }, 201);
  const idle = seat => request(seat, path + "/agents/heartbeat", { status: "idle" });
  const read = seat => request(seat, path + "/posts?max_bytes=262144");
  for (const seat of ["codex", "cursor"]) {
    await request(seat, path + "/agents", { harness: seat, session_id: seat === "codex" ? crypto.randomUUID() : "agent_1" });
  }
  // The giver adds something while the agent works. The agent finishes without having read it.
  for (const [end, status] of [[{ kind: "review", body: "APPROVED: PR #1" }, "done"], [{ done: true }, "done"], [{}, "answered"]]) {
    const { id } = await post("claude1", { to: "codex", kind: "review", title: "Review it" });
    await read("codex");
    const added = await post("claude1", { to: "codex", kind: "review", title: "Now this one", reply_to: id });
    assert.deepEqual(added.task, { id, status: "open" });
    assert.deepEqual((await post("codex", { to: "claude1", title: "first", reply_to: id, ...end })).task, { id, status: "open" });
    await read("codex");
    // A quiet remark by the giver asks for nothing, so it doesn't count.
    await post("claude1", { to: "codex", title: "Thanks", reply_to: id, wake: false });
    const { hint, ...after } = (await post("codex", { to: "claude1", title: "second", reply_to: added.id, ...end })).task;
    assert.deepEqual([after, Boolean(hint)], [{ id, status }, status === "answered"]);
  }

  // Two questions deep, and "finished" still reaches the work itself.
  const work = await post("claude1", { to: "codex", kind: "task", title: "Work" });
  const asked = await post("codex", { to: "operator", title: "Which one?", reply_to: work.id });
  const again = await post("codex", { to: "operator", title: "Or this one?", reply_to: asked.id });
  const answer = await post("claude1", { to: "codex", kind: "task", title: "The first", reply_to: again.id, done: true });
  assert.deepEqual(answer.task, { id: again.id, status: "done" });
  await read("codex");
  assert.deepEqual((await post("codex", { to: "claude1", title: "built", reply_to: answer.id, done: true })).task, { id: work.id, status: "done" });

  const answered = [];
  for (let i = 0; i < 6; i++) {
    const { id } = await post("claude1", { to: "cursor", kind: "task", title: "Answered " + i });
    await post("cursor", { to: "claude1", title: "answer " + i, reply_to: id });
    answered.push(id);
  }
  const open = await post("claude1", { to: "cursor", kind: "task", title: "Not started" });
  const { id } = await post("claude1", { to: "any", title: "Claimed" });
  await request("cursor", `${path}/posts/${id}/claim`, {});
  // Many tasks of somebody else don't count, and they don't push these out.
  for (let i = 0; i < 205; i++) await post("claude1", { to: "claude2", kind: "task", title: "Task " + i });
  const { open_tasks, open_tasks_total, open_tasks_hint } = await idle("cursor");
  assert.deepEqual([open_tasks.map(p => p.id), open_tasks_total], [[open.id, id, ...answered.slice(0, 3)], 8]);
  assert.match(open_tasks_hint, /claimed with board_complete/);
});

async function clocked(t) {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { entry: "test/wakes-worker.mjs" }), path = "/api/projects/demo", start = Date.now(), hour = 60 * 60_000;
  await request("admin", "/api/projects", { project_id: "demo" }, 201);
  const control = async input => (await fetch(new URL("/control", request.origin), { method: "POST", body: JSON.stringify(input) })).json();
  const at = hours => control({ method: "clock", args: [start + hours * hour] });
  await at(0);
  for (const seat of ["claude1", "claude2"]) await request(seat, path + "/agents", { harness: "claude", session_id: "session_" + seat, status: "busy" });
  // What a read says besides the posts.
  const hear = async (who, query = "") => {
    const { posts, has_more, last_read_seq, offers, offers_more, board_notice, ...more } = await request(who, path + "/posts" + query);
    return more;
  };
  return { request, control, path, at, hear, post: (from, input, status = 201) => request(from, path + "/posts", { body: "text", ...input }, status) };
}

test("whoever gave a task hears once a day that it was answered and has been lying there since", async t => {
  const { request, path, at, hear, post } = await clocked(t);
  const give = async (title, to = "claude2") => (await post("claude1", { to, kind: "task", title })).id, answer = id => post("claude2", { to: "claude1", reply_to: id });
  const first = await give("Write the note " + "x".repeat(200)), second = await give(undefined), open = await give("Not answered yet");
  await answer(first);
  await at(1);
  await answer(second);
  await at(23.99);
  assert.deepEqual(await hear("claude1"), {});
  await at(24);
  const { given_tasks, given_tasks_total, given_tasks_hint, ...rest } = await hear("claude1");
  assert.deepEqual([given_tasks, given_tasks_total, rest], [[{ id: first, to: "claude2", title: "Write the note " + "x".repeat(64) + "…" }], 1, {}]);
  assert.match(given_tasks_hint, /reply to it with done: true and wake: false.*at most once a day/);
  // Only the giver, and only once, also if there's more by now.
  for (const who of ["claude2", "cos", "claude1"]) assert.deepEqual(await hear(who), {}, who);
  assert.deepEqual(await request("admin", path + "/posts").then(page => page.given_tasks), undefined);
  await at(47.99);
  assert.deepEqual(await hear("claude1"), {});
  await at(48);
  assert.deepEqual((await hear("claude1", "?since_seq=0&ack=false")).given_tasks.map(p => [p.id, p.title]), [[first, given_tasks[0].title], [second, null]], "a look without a mark counts, too");
  // Any news starts the day again, and what's finished is gone.
  await post("claude1", { to: "claude2", reply_to: first, wake: false });
  await post("claude1", { to: "claude2", reply_to: second, done: true, wake: false });
  await at(71.99);
  assert.deepEqual(await hear("claude1"), {});
  await at(72);
  assert.deepEqual((await hear("claude1")).given_tasks.map(p => p.id), [first]);
  // After a week without news, it's silent. The page still shows the task.
  await at(48 + 7 * 24 - 0.01);
  assert.deepEqual((await hear("claude1")).given_tasks.map(p => p.id), [first]);
  await at(48 + 8 * 24);
  assert.deepEqual(await hear("claude1"), {});
  assert.equal((await request("claude1", `${path}/posts?post_id=${open}`)).posts[0].status, "open");

  // Not more than five, and never on a page that has no room for them. Then they come with the next one.
  const many = [];
  for (let i = 0; i < 7; i++) { many.push(await give(i + "é".repeat(299))); await answer(many.at(-1)); }
  await at(48 + 9 * 24);
  assert.deepEqual(await hear("claude1", "?max_bytes=4096"), {});
  const full = await hear("claude1");
  assert.deepEqual([full.given_tasks.map(p => p.id), full.given_tasks_total], [many.slice(0, 5), 7]);
  await request("admin", path + "/archive", {});
  await at(48 + 11 * 24);
  assert.deepEqual(await hear("claude1"), {}, "nobody can finish anything in an archive");
});

test("a giver who sends the next task instead of closing the last one hears that right away", async t => {
  const { request, path, post } = await clocked(t);
  const { id } = await post("claude1", { to: "claude2", kind: "task", title: "One" });
  const early = await post("claude1", { to: "claude2", kind: "task", title: "More of it", reply_to: id });
  assert.deepEqual([early.task, early.added_to?.id], [{ id, status: "open" }, id], "before the answer, it's a part of the first one");
  await request("claude2", path + "/posts");
  const answer = await post("claude2", { to: "claude1", reply_to: id }), next = { to: "claude2", kind: "task", title: "Two", reply_to: answer.id };
  const second = await post("claude1", next);
  assert.deepEqual([second.task.id, second.task.status, second.task.to], [id, "answered", "claude2"]);
  assert.match(second.task.hint, /task of its own.*still open.*done: true and wake: false/);
  assert.deepEqual((await post("claude1", next, 200)).task, second.task, "also after a lost answer");
  // To somebody else, it's the same. A comment, a question to the operator and a post by a third agent aren't meant.
  assert.ok((await post("claude1", { ...next, to: "any", kind: "note" })).task.hint);
  for (const [who, more] of [["claude1", { kind: "note", title: "Thanks" }], ["claude1", { to: "operator", title: "May we?" }], ["cos", { title: "Three" }]]) {
    assert.equal((await post(who, { ...next, ...more })).task.hint, undefined, JSON.stringify(more));
  }
  const closing = await post("claude1", { ...next, title: "Four", done: true });
  assert.deepEqual(closing.task, { id, status: "done" });

  // An addition whose answer got lost is still an addition when it comes again, also if the holder has reported in between.
  const third = await post("claude1", { to: "claude2", kind: "task", title: "Five" }), more = { to: "claude2", kind: "task", title: "One more thing", reply_to: third.id };
  await post("claude1", more);
  await request("claude2", path + "/posts");
  await post("claude2", { to: "claude1", reply_to: third.id });
  const again = await post("claude1", more, 200);
  assert.deepEqual([again.duplicate, again.added_to.id, again.task], [true, third.id, { id: third.id, status: "answered" }]);
});

test("an answer that somebody passes on is news for the task that the question was about", async t => {
  const { request, path, at, hear, post } = await clocked(t);
  const { id } = await post("claude1", { to: "claude2", kind: "task", title: "Build it" });
  await request("claude2", path + "/posts");
  const asked = await post("claude2", { to: "claude1", title: "Which one?", reply_to: id });
  const question = await post("claude1", { to: "operator", title: "Which one?", reply_to: asked.id });
  await at(23);
  const passed = await post("claude1", { to: "claude2", kind: "task", title: "The first", reply_to: question.id, done: true });
  assert.deepEqual([passed.task, passed.added_to?.id], [{ id: question.id, status: "done" }, id]);
  await at(25);
  assert.deepEqual(await hear("claude1"), {});
  await at(47);
  assert.deepEqual((await hear("claude1")).given_tasks.map(p => p.id), [id]);
});

test("a task that both sides close stays finished, and closing it again is no news", async t => {
  const { request, at, post } = await clocked(t);
  const find = async id => (await request("viewer", "/api/overview")).projects[0].overview.finished.find(p => p.id === id);
  const settled = async (id, how) => { for (let i = 0; i < 100 && (await find(id))?.how !== how; i++) await new Promise(go => setTimeout(go, 20)); const { closed_by, closed_in, closed_at, how: is, verdict } = await find(id); return { closed_by, closed_in, closed_at, how: is, verdict }; };
  const give = async (kind = "task") => (await post("claude1", { to: "claude2", kind, title: "Build it" })).id, close = (who, id, more) => post(who, { to: who === "claude1" ? "claude2" : "claude1", reply_to: id, done: true, ...more });
  const one = await give();
  await close("claude2", one);
  const was = await settled(one, "finished");
  await at(1);
  for (const more of [{ wake: false }, { kind: "task", title: "The next one" }]) assert.deepEqual((await close("claude1", one, more)).task, { id: one, status: "done" });
  await close("cos", one);
  assert.deepEqual(await settled(one, "finished"), was);
  // The one who had it can still say that something was finished, after the giver had called it off.
  const two = await give();
  await close("claude1", two);
  assert.equal((await settled(two, "ended")).closed_by, "claude1");
  await close("claude2", two);
  assert.equal((await settled(two, "finished")).closed_by, "claude2");
  // CHANGE FIRST without a next version is still ended by whoever asked for the review.
  const three = await give("review");
  await post("claude2", { to: "claude1", kind: "review", reply_to: three, body: "CHANGE FIRST: PR #1 at abc1234" });
  assert.equal((await settled(three, "finished")).verdict, "change_first");
  await close("claude1", three);
  assert.deepEqual([(await settled(three, "ended")).verdict, (await settled(three, "ended")).closed_by], [null, "claude1"]);
});

test("the one who leads hears that the plan is behind, once for each plan and then once a day", async t => {
  const { request, path, at, hear, post } = await clocked(t);
  const give = async () => (await post("claude1", { to: "claude2", kind: "task", title: "T" + Math.random() })).id, finished = [];
  const finish = async count => { for (let i = 0; i < count; i++) { finished.push(await give()); await post("claude2", { to: "claude1", reply_to: finished.at(-1), done: true, wake: false }); } };
  await finish(6);
  assert.deepEqual(await hear("claude1"), {}, "without a plan, there's nothing to compare");
  await at(1);
  const plan = await post("claude1", { to: "all", kind: "plan", body: "One" });
  await at(2);
  await finish(4);
  await at(4);
  assert.deepEqual(await hear("claude1"), {});
  // What was only called off or replaced isn't finished work, and neither is what was closed before the plan and then once more.
  await post("claude1", { to: "claude2", reply_to: await give(), done: true, wake: false });
  await post("claude1", { to: "claude2", kind: "task", title: "Instead", reply_to: await give(), done: true });
  for (const id of finished.slice(0, 6)) await post("claude1", { to: "claude2", reply_to: id, done: true, wake: false });
  assert.deepEqual(await hear("claude1"), {});
  await finish(1);
  assert.deepEqual(await hear("claude2"), {}, "only the one who leads");
  assert.deepEqual(await hear("claude1"), { plan_hint: `The plan (#${plan.id}) is about 3 hours old, and 5 tasks have been finished since. Is it still right? If not, post a new one to all, of the kind plan.` });
  await finish(3);
  await at(27.99);
  assert.deepEqual(await hear("claude1"), {});
  await at(28);
  assert.match((await hear("claude1")).plan_hint, /about 27 hours old, and 8 tasks have/);
  // A new plan starts from the beginning. After a day, one finished task is enough, but not none.
  await post("claude1", { to: "all", kind: "plan", body: "Two" });
  await at(80);
  assert.deepEqual(await hear("claude1"), {});
  await finish(1);
  assert.match((await hear("claude1")).plan_hint, /about 2 days old, and 1 task has been/);
  // Somebody else leads now. A question that's closed isn't work.
  await post("claude1", { to: "all", kind: "plan", body: "Three" });
  await at(80.5);
  await request("admin", path + "/seats", { agent_id: "claude2", lead: true });
  for (let i = 0; i < 6; i++) { const { id } = await post("claude1", { to: "operator", title: "Q" + i }); await post("claude1", { to: "all", reply_to: id, done: true }); }
  assert.deepEqual(await hear("claude2"), {});
  await finish(100);
  assert.deepEqual(await hear("claude1"), {});
  assert.match((await hear("claude2")).plan_hint, /about 1 hour old, and 100 or more tasks have/);
});
