import assert from "node:assert/strict";
import { test } from "node:test";
import { place } from "../src/tasks.ts";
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
    ["claude1", { to: "somebody" }, 400, "invalid_arguments"],
  ]) assert.deepEqual(await post(from, input, status), { error: code });
  assert.equal((await request("admin", path)).posts.length, 3);
  // A question wakes nobody, and it has no recipient that could be registered.
  const { targeted } = await request("poller", "/api/poll");
  assert.deepEqual(targeted.map(w => [w.agent_id, w.max_post_seq]), [["claude2", task.id]]);
  assert.equal(question.recipient_registered, undefined);

  // The three new columns aren't part of what agents see.
  const answer = await post("claude2", { to: "claude1", reply_to: task.id });
  assert.deepEqual([answer.task, answer.status], [{ id: task.id, status: "answered" }, "open"]);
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
    assert.deepEqual((await post("codex", { to: "claude1", title: "second", reply_to: added.id, ...end })).task, { id, status });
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
