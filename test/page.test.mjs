import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import { serve } from "../page/serve.ts";
import { brainFile, judge, pullRequest, view } from "../page/view.ts";
import { localWorker } from "./worker.mjs";

const now = Date.UTC(2026, 0, 15, 12), minute = 60_000, hour = 60 * minute, day = 24 * hour;
const agent = (agent_id, status, since = now, acted_at = since) => ({ agent_id, status, since, heartbeat_at: since, acted_at });
const task = (id, more = {}) => ({
  id, title: "Task " + id, from: "claude1", to: "codex", kind: "task", status: "open", started: true, created_at: now, news_at: now,
  part_of: null, claimed_by: null, lease_expires_at: null, ...more,
});
const question = (id, more = {}) => ({ id, title: "Question " + id, from: "claude1", created_at: now, part_of: null, text: "Why it matters", ...more });
const board = (more = {}) => ({
  agents: [agent("codex", "busy")], questions: [], questions_total: more.questions?.length ?? 0, open: [],
  open_total: more.open?.length ?? 0, answered_total: 0, finished: [], questions_closed: [], plan: null, ...more,
});
const project = (overview, more = {}) => ({ project_id: "demo", name: "Demo", repo: "example/demo", status: "active", reported_at: now, overview, ...more });
const zone = (...projects) => ({ id: "zone-a", name: "Work", owner: "Alex", projects });
const home = { id: "zone-b", name: "Home", owner: "Alex", projects: null };
const look = (zones, you = "Alex") => view(zones, you, now);
const only = (overview, more) => look([zone(project(overview, more))]).projects[0];

describe("when the page speaks up", () => {
  const note = (status, more, agentSince = now - 10 * day, acted = agentSince) => {
    const { note, alarm = false, unknown = false } = judge(task(1, more), board({ agents: status === undefined ? [] : [agent("codex", status, agentSince, acted)] }), now);
    return [note, alarm, unknown];
  };
  const sent = age => ({ started: false, created_at: now - age, news_at: now - age });
  const read = age => ({ created_at: now - 10 * day, news_at: now - age });

  test("a task that nobody has read: only an agent that rests should have picked it up", () => {
    for (const status of ["idle", "offline"]) {
      assert.deepEqual(note(status, sent(14 * minute)), ["sent", false, false]);
      assert.deepEqual(note(status, sent(15 * minute)), ["unread", true, false]);
      // It worked on something else until a minute ago, so the next wake is only just on its way.
      assert.deepEqual(note(status, sent(3 * hour), now - minute), ["sent", false, false]);
      assert.deepEqual(note(status, sent(day), now - minute), ["unread", true, false]);
    }
    assert.deepEqual(note("busy", sent(100 * minute), now - 100 * minute), ["queued", false, false]);
    assert.deepEqual(note("busy", sent(3 * hour), now - 3 * hour), ["silent", true, false]);
    assert.deepEqual(note("busy", sent(3 * hour), now - 3 * hour, now - hour), ["queued", false, false]);
    // Without a status, only the time counts, and the page says that it doesn't know more.
    for (const status of [null, undefined]) {
      assert.deepEqual(note(status, sent(14 * minute)), ["sent", false, true]);
      assert.deepEqual(note(status, sent(15 * minute)), ["unread", true, true]);
    }
  });

  test("a task that somebody has read: quiet after 30 minutes, stuck after 2 hours", () => {
    for (const status of ["idle", "offline", null, undefined]) {
      const unknown = !status;
      assert.deepEqual(note(status, read(29 * minute)), ["working", false, unknown]);
      assert.deepEqual(note(status, read(30 * minute)), ["quiet", false, unknown]);
      assert.deepEqual(note(status, read(119 * minute)), ["quiet", false, unknown]);
      assert.deepEqual(note(status, read(2 * hour)), ["stuck", true, unknown]);
    }
    // An agent that has only just finished something else hasn't left this one alone yet.
    assert.deepEqual(note("idle", read(5 * hour), now - 10 * minute), ["working", false, false]);
    assert.deepEqual(note("idle", read(day), now - 10 * minute), ["stuck", true, false]);
    // A long piece of work is no problem, as long as the agent does anything on the board.
    assert.deepEqual(note("busy", read(5 * hour), now - 5 * hour, now - 119 * minute), ["working", false, false]);
    assert.deepEqual(note("busy", read(5 * hour), now - 5 * hour, now - 2 * hour), ["silent", true, false]);
  });

  test("a reported task never counts as stuck, and one for anyone needs a valid claim", () => {
    for (const age of [minute, 9 * day]) assert.deepEqual(note("idle", { status: "answered", ...read(age) }), ["answered", false, false]);
    const any = (age, more) => note("busy", { to: "any", ...read(age), ...more });
    assert.deepEqual(any(119 * minute), ["free", false, false]);
    assert.deepEqual(any(2 * hour), ["free", true, false]);
    assert.deepEqual(any(3 * hour, { status: "claimed", claimed_by: "codex", lease_expires_at: now + 1 }), ["working", false, false]);
    // Out of time, so it's free again since then.
    assert.deepEqual(any(3 * hour, { status: "claimed", claimed_by: "codex", lease_expires_at: now - minute }), ["free", false, false]);
    assert.deepEqual(any(5 * hour, { status: "claimed", claimed_by: "codex", lease_expires_at: now - 2 * hour }), ["free", true, false]);
  });

  test("an agent that waits for somebody isn't stuck", () => {
    const waits = (overview, status = "idle") => judge(task(5, read(day)), board({ agents: [agent("codex", status, now - 5 * hour)], ...overview }), now).waits_for;
    const given = (id, more) => task(id, { from: "codex", to: "cursor", part_of: 5, ...more });
    for (const status of ["idle", "offline", null, "busy"]) assert.equal(waits({ open: [given(6)] }, status), "cursor");
    assert.equal(waits({ questions: [question(7, { from: "codex", part_of: 5 })], open: [given(6)] }), "operator");
    for (const more of [{ part_of: 4 }, { status: "answered" }, { from: "claude2" }, { to: "codex" }]) assert.equal(waits({ open: [given(6, more)] }), undefined);
    // Work that doesn't say what it's for could be for anything. It must not hide that this task is stuck.
    const other = board({ agents: [agent("codex", "idle", now - 5 * hour)], open: [given(6, { part_of: null })], questions: [question(7, { from: "codex" })] });
    assert.deepEqual(judge(task(5, read(3 * hour)), other, now), { note: "stuck", since: now - 3 * hour, alarm: true });
    // Nobody has read it, so it can't be the reason.
    assert.equal(judge(task(5, sent(day)), board({ agents: [agent("codex", "idle", now - 5 * hour)], open: [given(6)] }), now).note, "unread");
  });
});

describe("what the page shows of a project", () => {
  test("each project has one state, and a question comes before everything else", () => {
    const stuck = task(1, { created_at: now - day, news_at: now - 3 * hour }), agents = [agent("codex", "idle", now - 3 * hour)];
    assert.equal(only(board()).state, "done");
    assert.equal(only(board({ open: [task(1)] })).state, "ok");
    assert.equal(only(board({ open: [task(2), stuck], agents })).state, "stuck");
    assert.equal(only(board({ open: [stuck], agents, questions: [question(3)] })).state, "asked");
    assert.equal(only(board({ open: [stuck], agents }), { reported_at: now - 3 * hour }).state, "old");
    assert.equal(only(null).state, "old");
    // An old question is still the most important thing, and the page says that it's old.
    const late = only(board({ questions: [question(3)] }), { reported_at: now - 3 * hour });
    assert.deepEqual([late.state, late.old], ["asked", true]);
  });

  test("the page never claims more than it knows", () => {
    const good = project(board());
    assert.equal(look([zone(good)]).owners[0].complete, true);
    // A zone without projects is no error, and one that doesn't answer is.
    const alex = { name: "Alex", you: true, color: 0, complete: true, silent: [], empty: [], refused: [] };
    assert.deepEqual(look([zone()]), { now, projects: [], owners: [{ ...alex, empty: ["Work"] }] });
    assert.deepEqual(look([zone(good), home]).owners, [{ ...alex, complete: false, silent: ["Home"] }]);
    for (const p of [project(null), project(board(), { reported_at: now - 2 * hour - 1 }), project(board(), { reported_at: undefined })]) {
      assert.equal(look([zone(good, p)]).owners[0].complete, false);
    }
    // What's missing for one owner says nothing about the other.
    assert.deepEqual(look([zone(good), { ...home, owner: "Sam" }]).owners.map(o => [o.name, o.complete]), [["Alex", true], ["Sam", false]]);
    assert.deepEqual(look([zone(good), { ...home, owner: "Sam", projects: [project(null)] }]).owners.map(o => o.complete), [true, false]);
    // A project that makes no sense counts as unknown and doesn't hide the others.
    const mixed = look([zone(project({ agents: "?" }, { project_id: "new" }), good)]);
    assert.deepEqual(mixed.projects.map(p => [p.id, p.old]), [["new", true], ["demo", false]]);
    assert.equal(mixed.owners[0].complete, false);
    // Archived projects can't change anymore.
    assert.deepEqual(look([zone(project(undefined, { status: "archived" }))]).projects, []);
    // Nobody can tell whether a project asks its questions on the board, until it has done so once.
    assert.equal(only(board()).tracked, false);
    assert.equal(only(board({ questions: [question(1)] })).tracked, true);
  });

  test("long lists say how much is missing, and what waits longest isn't hidden", () => {
    const open = [...Array.from({ length: 3 }, (_, i) => task(10 + i)), task(2, { status: "answered" })];
    const p = only(board({ open, open_total: 5, answered_total: 4, questions: [question(1)], questions_total: 3 }));
    assert.deepEqual([p.more, p.more_answered, p.more_questions], [2, 3, 2]);
    const stuck = task(1, { created_at: now - day, news_at: now - 3 * hour });
    const { doing } = only(board({ open: [task(9, { to: "claude2" }), stuck], agents: [agent("codex", "idle", now - 3 * hour), agent("claude2", "busy")] }));
    assert.deepEqual(doing.map(c => c.id), [1, 9]);
  });

  test("done is what somebody has said is done, with its verdict, and what's only reported is neither running nor done", () => {
    const end = { closed_at: now - hour, closed_by: "codex", closed_in: 20 };
    const { done, doing, reported, state, agents } = only(board({
      finished: [{ ...task(1), ...end, verdict: "approved" }],
      questions_closed: [{ ...question(2), ...end, closed_at: now - minute, closed_by: "claude1" }],
      open: [task(3, { status: "answered", news_at: now - 2 * day }), task(4, { status: "answered" })],
    }));
    assert.deepEqual(done.map(c => [c.id, c.how, c.verdict, c.by]), [[2, "question", null, "claude1"], [1, "done", "approved", "codex"]]);
    assert.deepEqual([doing, reported.map(c => c.id), state, agents[0].task], [[], [4, 3], "done", null]);
  });

  test("the page says how something ended, if the board does", () => {
    const how = (kind, how, verdict = null) => {
      const { done, rounds } = only(board({ finished: [ended(1, kind, "codex", hour, verdict, { how })] }));
      return [...done, ...rounds][0].how;
    };
    for (const kind of ["task", "review"]) assert.deepEqual(["replaced", "ended", null, undefined].map(word => how(kind, word)), ["replaced", "ended", "done", "done"]);
    // A review that its reviewer has closed without a result must not sound like an approval.
    assert.deepEqual([how("task", "finished"), how("review", "finished"), how("run_sheet", "finished"), how("review", "finished", "approved")], ["finished", "done", "done", "done"]);
  });

  test("an agent that rests and doesn't pick up its mail needs a look, also without a task", () => {
    const mail = (status, unread_since, since = now - day, more = {}) => {
      const p = only(board({ agents: [{ ...agent("codex", status, since), unread_since }], ...more }));
      return [p.mail.map(m => [m.agent, m.since, m.unknown]), p.state];
    };
    const late = now - 15 * minute, found = [[["codex", late, false]], "stuck"], none = [[], "done"];
    for (const status of ["idle", "offline"]) assert.deepEqual(mail(status, late), found);
    assert.deepEqual(mail(null, late, null), [[["codex", late, true]], "stuck"]);
    // Not late yet, or the moment is still ahead, as for a quiet post. A Worker from before 1.6.0 doesn't say anything.
    for (const at of [late + 1, now + minute, null, undefined]) assert.deepEqual(mail("idle", at), none);
    // It has only just become free, so the next wake is on its way. After a day, that's no reason anymore.
    assert.deepEqual([mail("idle", now - hour, now - minute), mail("idle", now - day, now - minute)[1], mail("busy", now - 3 * day)], [none, "stuck", none]);
    // The task that it hasn't read says the same. One that it has read says something else.
    const unread = task(1, { started: false, created_at: late, news_at: late });
    assert.deepEqual(mail("idle", late, now - day, { open: [unread] }), [[], "stuck"]);
    assert.deepEqual(mail("idle", late, now - day, { open: [task(1)] }), found);
    assert.deepEqual(mail("idle", late, now - day, { open: [{ ...unread, to: "cursor" }] })[0], found[0]);
  });

  // Who closed it, how long ago, and with which verdict.
  const ended = (id, kind, by, age, verdict = null, more = {}) =>
    ({ ...task(id, { kind, created_at: now - age - minute, ...more }), closed_at: now - age, closed_by: by, closed_in: id + 50, verdict });

  test("a review counts as finished only with a result", () => {
    const { done, rounds, doing, state } = only(board({ finished: [
      ended(1, "run_sheet", "codex", 5 * hour, "change_first"),
      // The one who asked for it has closed the old version. That replaces the verdict on the board.
      ended(2, "run_sheet", "claude1", 4 * hour), ended(3, "review", "claude1", 3 * hour),
      ended(4, "run_sheet", "codex", 2 * hour, "approved", { part_of: 1 }),
      // The reviewer or somebody else has ended it in other words, and a task isn't a review.
      ended(5, "review", "codex", hour), ended(6, "review", "cos", 30 * minute), ended(7, "task", "claude1", minute),
    ] }));
    assert.deepEqual([done.map(c => c.id), rounds.map(c => c.id), doing, state], [[7, 6, 5, 4], [3, 2, 1], [], "done"]);
  });

  test("after a review asked for changes, the one who asked for it has to act until the next version is out", () => {
    const asked = (age, ...others) => only(board({ finished: [ended(1, "review", "codex", age, "change_first"), ...others.filter(p => p.closed_at)], open: others.filter(p => !p.closed_at) }));
    const { doing: [c], done, rounds, state, agents } = asked(hour);
    assert.deepEqual([c.id, c.by, c.to, c.note, c.asked_by, c.since, c.alarm], [1, "claude1", "codex", "changes", "codex", now - hour, false]);
    assert.deepEqual([done, rounds, state, agents.map(a => a.task)], [[], [], "ok", [null]]);
    // Forgotten for a day, it needs a look like every other task.
    assert.deepEqual([asked(day - 1).state, asked(day).state, asked(day).doing[0].alarm], ["ok", "stuck", true]);
    // The next version is a reply to this review, also if somebody else looks at it now.
    const waits = (...others) => asked(hour, ...others).doing.some(c => c.id === 1), next = { created_at: now - minute, part_of: 1 };
    for (const version of [task(2, next), task(2, { ...next, to: "cursor" }), task(2, { ...next, status: "answered" }), ended(2, "review", "codex", minute, "approved", next)]) {
      assert.equal(waits(version), false);
    }
    // Anything else between the same two hides nothing: another review, another job, or a part that was given before the answer.
    for (const other of [ended(2, "review", "codex", minute, "approved", { ...next, part_of: null }), task(2, { ...next, part_of: null }), task(2, { ...next, part_of: 7 }),
      task(2, { ...next, created_at: now - 2 * hour }), task(2, { ...next, from: "codex", to: "claude1" })]) assert.equal(waits(other), true);
    assert.equal(only(board({ finished: [ended(1, "review", "codex", hour, "change_first")], agents: [agent("claude1", "idle")] })).agents[0].task.note, "changes");
  });

  test("a commit ID is as short as people write it, wherever the page shows text", () => {
    const id = "0123456789abcdef0123456789abcdef01234567", said = `PR #5 at ${id}: go, and ${id.toUpperCase()}`, short = "PR #5 at 0123456: go, and 0123456";
    const { questions: [q], doing: [c], plan, agents: [a] } = only(board({
      questions: [question(1, { title: said, text: said })], open: [task(2, { title: said })], plan: { id: 3, from: "claude1", created_at: now, lines: [said], lines_total: 1 },
    }));
    assert.deepEqual([q.title, q.text, c.title, plan.lines, a.task.title, c.pr.number], [short, short, short, [short], short, 5]);
    // Only a whole ID. Everything else stays as it is.
    for (const title of [id.slice(1), id + "0", "x" + id, "0123456"]) assert.equal(only(board({ open: [task(2, { title })] })).doing[0].title, title);
  });

  test("an agent's line names the task that needs a look, and otherwise its newest one", () => {
    const line = (open, status, since) => only(board({ open, agents: [agent("codex", status, since)] })).agents[0].task;
    assert.equal(line([task(1), task(3), task(2)], "busy").id, 3);
    assert.deepEqual(line([task(1, { created_at: now - day, news_at: now - 3 * hour }), task(3)], "idle", now - 3 * hour), { id: 1, title: "Task 1", note: "stuck", alarm: true });
    assert.equal(line([task(1, { status: "answered" })], "idle"), null);
  });

  test("a link to a pull request is built only from a number and a checked repository", () => {
    assert.deepEqual(pullRequest("Please review PR #42 at abc", "example/demo"), { number: 42, url: "https://github.com/example/demo/pull/42" });
    assert.equal(pullRequest("pr 7", "example/my.demo_1").url, "https://github.com/example/my.demo_1/pull/7");
    for (const title of ["No number", "SPR #4", "PR #1234567", "PR #x", null]) assert.equal(pullRequest(title, "example/demo"), null, title);
    for (const repo of [null, "", "demo", "a/b/c", "../demo", "example/..", "example/.", "-a/b", "evil.test/x?/y", "a b/c", "example/demo#x", "example@evil/demo"]) {
      assert.equal(pullRequest("PR #1", repo), null, repo);
      assert.equal(brainFile(repo), null, repo);
    }
    assert.equal(brainFile("example/demo"), "https://github.com/example/demo/blob/HEAD/BRAIN.md");
    assert.equal(brainFile("example/my.demo_1"), "https://github.com/example/my.demo_1/blob/HEAD/BRAIN.md");
    assert.equal(only(board()).brain, "https://github.com/example/demo/blob/HEAD/BRAIN.md");
    assert.equal(only(board(), { repo: null }).brain, null);
    // A title that shows nothing counts as none.
    assert.deepEqual(["\u200b\u202e ", "", "  ", "a"].map(title => only(board({ open: [task(1, { title })] })).doing[0].title), [null, null, null, "a"]);
  });
});

const html = await readFile("page/page.html", "utf8");
const settings = (...ids) => JSON.stringify(ids.map(id => ({ id, name: id, owner: id === "zone-a" ? "Alex" : "Sam", url: `https://${id}.test/ignored?x=1` })));
const users = (...list) => JSON.stringify(list.map(([email, name, zones]) => ({ email, name, zones })));
const env = {
  ZONES: settings("zone-a", "zone-b"), TOKEN_VIEWER_ZONE_A: "secret-key-a", TOKEN_VIEWER_ZONE_B: "secret-key-b",
  USERS: users(["alex@page.test", "Alex", ["zone-a", "zone-b"]], ["Sam@Page.test ", "Sam", ["zone-b"]], ["guest@page.test", "Guest", ["zone-a", "zone-b"]], ["nothing@page.test", "Nobody", []], ["nick@page.test", "Nick", ["zone-a"]]),
};
const as = email => ({ aud: "x", getIdentity: async () => ({ email }) });
const signedIn = as("alex@page.test");
const ask = (path, more = {}) => new Request("https://page.test" + path, more);
const answer = (trust_zone, projects = []) => async () => Response.json({ trust_zone, now, projects });

describe("several people", () => {
  const each = async (url, options) => {
    const id = new URL(url).hostname.split(".")[0];
    return Response.json({ trust_zone: id, projects: [project(board({ questions: [question(1, { title: "Only in " + id })] }), { name: "In " + id })] });
  };
  const data = async (email, load = each) => (await serve(ask("/data"), env, as(email), html, load)).json();

  test("each one gets only their own zones, and the others aren't even asked", async () => {
    const asked = [];
    const load = (url, options) => { asked.push(url); return each(url, options); };
    assert.deepEqual((await data("alex@page.test", load)).projects.map(p => p.name), ["In zone-a", "In zone-b"]);
    asked.length = 0;
    const sam = await data("SAM@page.test", load);
    assert.deepEqual(asked, ["https://zone-b.test/api/overview"]);
    assert.doesNotMatch(JSON.stringify(sam), /zone-a|Alex|page\.test/);
    asked.length = 0;
    assert.deepEqual([(await data("nothing@page.test", load)).owners, asked], [[], []]);
  });

  test("whoever has signed in but isn't on the list gets nothing, and neither does anybody if the list is broken", async () => {
    const nobody = [as("eve@page.test"), as(""), as(" "), as(undefined), as("alex@page.test.evil"), as("lex@page.test"),
      // Lowercase, the Kelvin sign is a normal k. It must not turn a foreign address into one from the list.
      as("alex@page.test\u200b"), as("nic\u212A@page.test"), { getIdentity: async () => undefined },
      { getIdentity: async () => { throw new Error("alex@page.test"); } }, {}];
    const lists = [undefined, "", "not JSON", "{}", "null", "[]", "[{}]", users(["", "Alex", ["zone-a"]]), users(["alex@page.test", "Alex", "zone-a"]), users(["alex@page.test", "Alex"])];
    // Nor does an entry without an address fit a sign-in without one.
    const blank = [as(""), as(" "), as(undefined)].map(access => [access, { USERS: users(["", "Alex", ["zone-a"]], [" ", "Alex", ["zone-a"]]) }]);
    for (const [access, more] of [...nobody.map(access => [access, {}]), ...lists.map(USERS => [signedIn, { USERS }]), ...blank]) {
      for (const path of ["/", "/data", "/other"]) {
        const response = await serve(ask(path), { ...env, ...more }, access, html, () => assert.fail("asked a zone"));
        assert.deepEqual([response.status, await response.text()], [403, "You're signed in, but this page isn't set up for you."]);
      }
    }
  });

  test("you is whoever looks: their own projects come first, and the colors stay", async () => {
    const sees = async email => (await data(email)).owners.map(({ name, you, color }) => [name, you, color]);
    assert.deepEqual(await sees("alex@page.test"), [["Alex", true, 0], ["Sam", false, 1]]);
    const both = { ...env, USERS: users(["sam@page.test", "Sam", ["zone-a", "zone-b"]]) };
    const sam = await (await serve(ask("/data"), both, as("sam@page.test"), html, each)).json();
    assert.deepEqual(sam.owners.map(({ name, you, color }) => [name, you, color]), [["Sam", true, 1], ["Alex", false, 0]]);
    assert.deepEqual(sam.projects.map(p => p.owner), ["Sam", "Alex"]);
    // Somebody without a project of their own sees the others' and has no questions.
    assert.deepEqual(await sees("guest@page.test"), [["Alex", false, 0], ["Sam", false, 1]]);
  });
});

describe("what the Worker of the page answers", () => {
  test("without the sign-in, there's nothing to see, whatever is asked and however it's set up", async () => {
    let asked = 0;
    const load = async () => { asked++; return answer("zone-a")(); };
    for (const access of [undefined, null]) {
      for (const path of ["/", "/data", "/data/", "//data", "/%64ata", "/favicon.ico", "/data?access=1"]) {
        for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) {
          const headers = { "cf-access-jwt-assertion": "a.b.c", "cf-access-authenticated-user-email": "someone@page.test", cookie: "CF_Authorization=a.b.c" };
          const response = await serve(ask(path, { method, headers }), env, access, html, load);
          assert.equal(response.status, 403, `${method} ${path}`);
          assert.equal(await response.text(), "Sign-in required.");
        }
      }
      assert.equal((await serve(ask("/"), {}, access, html, load)).status, 403);
    }
    // With it, only two addresses exist, and nothing can be written.
    for (const [path, method, status] of [["/other", "GET", 404], ["/data", "POST", 405], ["/", "DELETE", 405]]) {
      assert.equal((await serve(ask(path, { method }), env, signedIn, html, load)).status, status);
    }
    assert.equal(asked, 0);
  });

  test("each zone gets only its own key, and no key ever comes out", async () => {
    const seen = [];
    const load = async (url, { headers, redirect }) => {
      seen.push([url, headers.authorization, redirect]);
      const id = new URL(url).hostname.split(".")[0];
      return Response.json({ trust_zone: id, projects: [project(board({ questions: [question(1)] }), { name: "In " + id })] });
    };
    const response = await serve(ask("/data"), env, signedIn, html, load);
    const text = await response.text();
    assert.deepEqual(seen, [["https://zone-a.test/api/overview", `Bearer ${env.TOKEN_VIEWER_ZONE_A}`, "manual"], ["https://zone-b.test/api/overview", `Bearer ${env.TOKEN_VIEWER_ZONE_B}`, "manual"]]);
    assert.deepEqual(JSON.parse(text).projects.map(p => p.name), ["In zone-a", "In zone-b"]);
    assert.doesNotMatch(text + JSON.stringify([...response.headers]), /secret-key|page\.test|\.test\/|authorization|token/i);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  test("what a zone has refused its bots shows for a day, and only if it makes sense", async () => {
    const at = Date.now(), minute = 60_000, eng = { agent_id: "eng", since: at - 90 * minute, last_at: at - minute, count: 12 };
    const get = async refused => (await (await serve(ask("/data"), env, signedIn, html, async url => {
      const id = new URL(url).hostname.split(".")[0];
      return Response.json({ trust_zone: id, projects: [], ...(id === "zone-a" && { refused }) });
    })).json()).owners.map(o => o.refused);
    assert.deepEqual(await get([eng, { ...eng, agent_id: "mkt", last_at: at - 25 * 60 * minute }]), [[{ zone: "zone-a", id: "eng", since: eng.since, at: eng.last_at, count: 12 }], []]);
    for (const wrong of [undefined, null, "x", [null], [{ ...eng, agent_id: 1 }], [{ ...eng, count: "12" }], [{ agent_id: "eng" }]]) assert.deepEqual(await get(wrong), [[], []]);
  });

  test("a zone that fails in any way is missing by name, and the others still show up", async t => {
    const logged = ["log", "error", "warn"].map(name => t.mock.method(console, name, () => {}));
    const big = new Error("secret-key-a at https://zone-a.test");
    for (const [name, first] of Object.entries({
      "an error with an answer": async () => Response.json({ trust_zone: "zone-a", projects: [] }, { status: 500 }),
      "refuses the key": async () => new Response("secret-key-a", { status: 401 }), "an older board": async () => Response.json({ error: "not_found" }, { status: 404 }),
      "goes elsewhere": async () => new Response(null, { status: 302, headers: { location: "https://evil.test" } }),
      "no JSON": async () => new Response("<html>"), "another zone": answer("zone-b"), "no list": async () => Response.json({ trust_zone: "zone-a" }), "throws": async () => { throw big; },
    })) {
      const load = (url, options) => url.includes("zone-a") ? first(url, options) : answer("zone-b", [project(board(), { reported_at: Date.now() })])();
      const text = await (await serve(ask("/data"), env, signedIn, html, load)).text(), data = JSON.parse(text);
      assert.deepEqual([data.owners.map(o => [o.name, o.complete, o.silent]), data.projects.length], [[["Alex", false, ["zone-a"]], ["Sam", true, []]], 1], name);
      // The page builds this GitHub link itself. Any other address would be one that a zone sent.
      assert.doesNotMatch(text.replaceAll("https://github.com/example/demo/blob/HEAD/BRAIN.md", ""), /secret-key|https:/);
    }
    // Without a key, with an address that isn't safe, or with settings that nobody can read, nothing is asked.
    for (const more of [{ ZONES: settings("zone-a"), TOKEN_VIEWER_ZONE_A: undefined }, { TOKEN_VIEWER_ZONE_A: "", TOKEN_VIEWER_ZONE_B: undefined },
      { ZONES: settings("zone-a").replace("https:", "http:"), TOKEN_VIEWER_ZONE_A: "secret-key-a" }, { ZONES: '[{"id":"zone-a","name":"x","url":"?"}]', TOKEN_VIEWER_ZONE_A: "secret-key-a" },
      { ZONES: "not JSON" }, { ZONES: "{}" }, { ZONES: undefined }]) {
      let asked = 0;
      const data = await (await serve(ask("/data"), { ...env, ...more }, signedIn, html, async () => { asked++; return answer("zone-a")(); })).json();
      assert.deepEqual([asked, data.owners.some(o => o.complete), data.projects], [0, false, []]);
    }
    for (const { mock } of logged) assert.equal(mock.callCount(), 0);
  });

  test("the page runs only its own script and turns no text into HTML", async () => {
    const [one, two] = [await serve(ask("/"), env, signedIn, html), await serve(ask("/"), env, signedIn, html)];
    const policy = one.headers.get("content-security-policy"), nonce = /script-src 'nonce-([\w-]+)'/.exec(policy)[1];
    assert.notEqual(policy, two.headers.get("content-security-policy"));
    const text = await one.text();
    assert.equal(text.split(`nonce="${nonce}"`).length, 3);
    assert.doesNotMatch(text, /NONCE/);
    assert.match(policy, /default-src 'none'.*frame-ancestors 'none'.*connect-src 'self'.*require-trusted-types-for 'script'/);
    assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|srcdoc|\son\w+=|<script (?!nonce)|(?:src|href)="/);
  });
});

// Just enough of a browser to run the page's own script and read what it writes. CI has no real one.
async function draw(data, { path = "", looked = null, answer = () => Response.json(data), meanwhile = () => {} } = {}) {
  class Node {
    constructor(tag) { Object.assign(this, { tag, children: [], style: {}, dataset: {}, classList: { toggle() {} } }); }
    focus() { document.activeElement = this; }
    append(...more) { this.children.push(...more.map(child => child instanceof Node ? child : String(child))); }
    replaceChildren(...more) { this.children = []; this.append(...more); }
    addEventListener() {}
    set textContent(value) { this.children = [String(value)]; }
    get textContent() { return this.children.map(child => child.textContent ?? child).join("|"); }
    all(test) { return this.children.filter(child => child instanceof Node).flatMap(child => [...test(child) ? [child] : [], ...child.all(test)]); }
  }
  const byId = Object.fromEntries(["main", "home", "live", "when"].map(id => [id, new Node("div")]));
  const script = html.slice(html.indexOf('<script nonce="NONCE">') + 22, html.indexOf("</script>"));
  const timers = [];
  const document = {
    getElementById: id => byId[id], createElement: tag => new Node(tag), addEventListener() {}, visibilityState: "visible", activeElement: null,
    querySelectorAll: wanted => { assert.equal(wanted, "main [data-at]"); return byId.main.all(node => node.dataset.at); },
  };
  runInNewContext(script, {
    document,
    location: { hash: "#" + path }, localStorage: { getItem: () => looked, setItem() {} }, fetch: async () => answer(), AbortSignal, Response,
    addEventListener() {}, setInterval: again => timers.push(again), scrollTo() {}, getSelection: () => ({ isCollapsed: true }), decodeURIComponent, console,
  });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  await settle();
  meanwhile(byId.main.all(node => node.dataset.at));
  // The same once more, as after half a minute. What it says must not depend on that.
  timers.forEach(again => again());
  await settle();
  const { main, when } = byId, find = name => main.all(node => (node.className ?? "").split(" ").includes(name));
  const text = main.textContent;
  // What JavaScript writes if something is missing or has the wrong form.
  assert.doesNotMatch(text, /\[object|undefined|\bnull\b|\bNaN\b|\bfalse\b|\btrue\b/);
  // A class without a style is usually one that somebody has removed for another part of the page.
  const css = html.slice(html.indexOf("<style"), html.indexOf("</style>")), classes = new Set(main.all(node => node.className).flatMap(node => node.className.split(" ")));
  assert.deepEqual([...classes].filter(name => !new RegExp(`\\.${name}(?![\\w-])`).test(css)), []);
  return { text, when: when.textContent, heading: main.all(node => node.tag === "h1")[0].textContent, find, main, focused: document.activeElement };
}

describe("what the page writes", () => {
  const time = Date.now(), at = (age, more = {}) => ({ created_at: time - age, news_at: time - age, ...more });
  const demo = (id, overview, more) => project(board(overview), { project_id: id, name: id + " name", reported_at: time, ...more });
  const resting = [agent("codex", "idle", time - 5 * hour), agent("cos", null, null)];
  const work = [
    { id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", {
      agents: resting, questions: [question(1, { ...at(9 * minute), title: "Which color?", text: "Green sells better." })],
      open: [task(2, { ...at(3 * hour), title: "Import, PR #5" }), task(3, { ...at(minute), to: "any", title: null }), task(4, { ...at(minute), to: "cos", started: false }), task(5, { ...at(hour), status: "answered" })], answered_total: 1, open_total: 3,
      plan: { id: 9, from: "claude1", created_at: time, lines: ["Next one"], lines_total: 3 },
    })] },
    { id: "zone-b", name: "Home", owner: "Sam", projects: [demo("garden", {
      agents: [agent("codex", "busy", time)], questions: [question(6, { ...at(hour), title: "Roses?" })],
      finished: [{ ...task(7, at(2 * hour)), closed_at: time - hour, closed_by: "codex", closed_in: 8, verdict: "approved" }],
    })] },
    { id: "zone-c", name: "Attic", owner: "Sam", projects: [] },
  ];

  test("the first view, for each of two people and for a guest", async () => {
    const alex = await draw(view(work, "Alex", time)), sam = await draw(view(work, "Sam", time)), guest = await draw(view(work, "Guest", time));
    assert.deepEqual([alex, sam, guest].map(page => page.heading), ["1 question for you", "1 question for you", "No questions for you on the board"]);
    assert.match(alex.find("you")[0].textContent, /Waiting for you\|Which color\?.*claude1 asked 9 min ago\|Green sells better\.\|Answer in claude1’s chat/);
    assert.match(alex.find("other")[0].textContent, /^Waiting for Sam\|Roses\?/);
    assert.match(sam.find("other")[0].textContent, /^Waiting for Alex\|Which color\?/);
    assert.match(alex.text, /Import, PR #5\|shop name\| · \|Alex\| · \|Stuck: no news for 3 h/);
    assert.match(alex.text, /garden name\| · \|Sam\| · Approved by codex · 1 h ago/);
    assert.match(alex.text, /Your projects.*Sam’s projects\|No active projects in Attic/);
    assert.match(guest.find("you")[0].textContent, /None of these projects is yours/);
    assert.match(alex.when, /^Live, updated just now$/);
    assert.match(alex.text, /3 tasks are running, 1 needs a look|2 tasks are running, 1 needs a look/);
    assert.match(alex.text, /1 for you, 3 running, 1 reported, 3 next/);
    // An answer that nobody has confirmed isn't finished, however long somebody was away.
    const back = await draw(view([{ ...work[0], projects: [demo("shop", { open: [task(1, { ...at(2 * day), status: "answered" })], answered_total: 1, open_total: 0 })] }], "Alex", time), { looked: String(time - 9 * day) });
    assert.match(back.text, /No tasks are running, nothing is stuck, nothing finished since you last looked.*No tasks running\|+1 reported\|.*Nothing yet\./);
  });

  test("a line for each bot that was refused something, and where to answer a question", async () => {
    const refused = [{ agent_id: "mkt", since: time - 3 * hour, last_at: time - 5 * minute, count: 12 }, { agent_id: "eng", since: time - hour, last_at: time - hour, count: 1 }];
    const questions = ["eng", "cursor"].map((from, i) => question(i + 1, { ...at(minute), from, title: from + " asks" }));
    const { text } = await draw(view([{ ...work[0], refused, projects: [demo("shop", { agents: resting, questions })] }], "Alex", time));
    assert.match(text, /Work \(Alex\) has refused at least 12 calls by the bot mkt since [^|]+, the last one 5 min ago\.\|Work \(Alex\) has refused a call by the bot eng 1 h ago\./);
    assert.match(text, /eng asks.*Answer in the chat of claude1 or cos.*cursor asks.*Answer in the chat of claude1 or cos/);
    // Where a bot leads, questions are answered there.
    const led = (lead, options) => draw(view([{ ...work[0], projects: [{ ...demo("shop", { agents: resting, questions }), overview: { ...demo("shop", { agents: resting, questions }).overview, lead } }] }], "Alex", time), options);
    assert.match((await led("eng")).text, /eng asks.*Answer in eng’s chat.*cursor asks.*Answer in the chat of eng or cos/);
    assert.match((await led("eng", { path: "zone-a/shop" })).text, /eng asks.*Answer in eng’s chat.*cursor asks.*Answer in the chat of eng or cos/);
    assert.match((await led("cos")).text, /eng asks.*Answer in the chat of cos(?! or)/);
    questions[1].from = "cos";
    assert.match((await led("eng")).text, /cursor asks.*Answer in cos’s chat/);
    questions[1] = { ...questions[1], from: "claude1", title: "claude1 asks" };
    for (const lead of ["cos", "claude1"]) assert.match((await led(lead)).text, /claude1 asks.*Answer in claude1’s chat/);
    assert.match((await led("eng")).text, /claude1 asks.*Answer in the chat of eng or cos/);
  });

  test("one project, seen by its owner and by somebody else", async () => {
    const own = await draw(view(work, "Alex", time), { path: "zone-a/shop" }), other = await draw(view(work, "Sam", time), { path: "zone-a/shop" });
    assert.equal(own.heading, "shop name");
    assert.doesNotMatch(own.text, /without an approval/);
    assert.match(own.text, /Waiting for you\|1\|Which color\?.*Answer in claude1’s chat/);
    assert.match(other.text, /Waiting for Alex\|1\|Which color\?.*Alex answers in claude1’s chat/);
    assert.match(own.text, /In progress\|3\|.*\|1 reported, not marked as finished\|Task 5\|codex · 1 h ago\|Next/);
    assert.match(own.text, /In progress\|3\|.*Task #3 without a title\|anyone · Nobody has taken it yet/);
    assert.match(own.text, /cos · Not read yet\. The status of cos isn’t known/);
    assert.match(own.text, /Next\|3\|The whole list\|Next one\|And 2 more\. Plan by claude1[^|]*\|Recently done/);
    assert.deepEqual(own.main.all(node => node.tag === "a").map(link => link.href), ["https://github.com/example/demo/pull/5", "https://github.com/example/demo/blob/HEAD/BRAIN.md"]);
    // With no plan, the link still says where the rest of the list is. Without a repository, there is no link.
    const empty = await draw(view([zone(project(board()))], "Alex", time), { path: "zone-a/demo" });
    assert.match(empty.text, /Next\|0\|The whole list\|No plan on the board yet/);
    const bare = await draw(view([zone(project(board(), { repo: null }))], "Alex", time), { path: "zone-a/demo" });
    assert.match(bare.text, /Next\|0\|No plan on the board yet/);
    assert.doesNotMatch(bare.text, /The whole list/);
    assert.deepEqual(bare.main.all(node => node.tag === "a"), []);
    // An address that's broken or names no project shows all projects.
    for (const path of ["%E0%A4%A", "zone-a/gone"]) assert.equal((await draw(view(work, "Alex", time), { path })).heading, "1 question for you");
  });

  test("rounds of a review don't count as finished, but they're still there", async () => {
    const version = (id, age, by, verdict) => ({ ...task(id, { ...at(age + minute), kind: "run_sheet", part_of: id > 1 ? id - 1 : null, title: "Steps, version " + id }), closed_at: time - age, closed_by: by, closed_in: 9, verdict });
    const overview = { finished: [version(1, 2 * hour, "codex", "change_first"), version(2, hour, "claude1", null), version(3, minute, "codex", "approved")] };
    const zones = [{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", overview)] }];
    const all = await draw(view(zones, "Alex", time)), one = await draw(view(zones, "Alex", time), { path: "zone-a/shop" });
    assert.match(all.text, /, 1 finished since you last looked/);
    assert.match(all.text, /\|1 done\|/);
    assert.doesNotMatch(all.text, /version [12]/);
    assert.match(one.text, /Recently done\|1\|Steps, version 3\|Approved by codex/);
    assert.match(one.text, /2 reviews without an approval\|Steps, version 2\|Closed by claude1 · 1 h ago\|Steps, version 1\|Changes asked for by codex · 2 h ago/);
    // Without a next version, it's still something to do, also in the first view.
    const waits = [{ ...zones[0], projects: [demo("shop", { agents: [agent("claude1", "idle", time)], finished: overview.finished.slice(0, 1) })] }];
    const first = await draw(view(waits, "Alex", time)), own = await draw(view(waits, "Alex", time), { path: "zone-a/shop" });
    assert.match(first.text, /1 task is running, nothing is stuck.*On track\|+1 running\|/);
    assert.match(own.text, /In progress\|1\|Steps, version 1\|claude1 · Changes asked for by codex 2 h ago.*Recently done\|0\|Nothing in the last 7 days$/);
  });

  test("the projects come right after the box, and the finished list stays short", async () => {
    const finished = Array.from({ length: 8 }, (_, i) => ({ ...task(20 + i, at(2 * hour)), closed_at: time - (i + 1) * minute, closed_by: "codex", closed_in: 40, verdict: null }));
    const page = await draw(view([{ ...work[0], projects: [demo("shop", { ...work[0].projects[0].overview, finished })] }, ...work.slice(1)], "Alex", time));
    const order = ["Waiting for you", "Your projects", "Sam’s projects", "Waiting for Sam", "Stuck or gone quiet", "Finished since you last looked"].map(text => page.text.indexOf(text));
    assert.ok(order[0] >= 0);
    assert.deepEqual(order, order.toSorted((a, b) => a - b));
    // Both stand in the same column, so a long list next to them can't push the projects down.
    assert.deepEqual(page.find("top")[0].children.map(column => [column.className, column.children.length]), [["main", 2], ["side", 3]]);
    // The newest six in this order, with garden's from an hour ago left out like Task 26 and 27.
    assert.deepEqual(page.find("side")[0].children.at(-1).all(node => node.tag === "b").map(node => node.textContent), [20, 21, 22, 23, 24, 25].map(id => "Task " + id));
    assert.match(page.text, /And 3 more in the projects\./);
  });

  test("a project names only agents that say they're busy and have done something lately", async () => {
    const lineOf = async (...agents) => (await draw(view([{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", { agents, open: [task(1, at(minute))] })] }], "Alex", time))).find("wide")[0].textContent;
    assert.match(await lineOf(agent("codex", "busy", time - hour), agent("cursor", "busy", time - 5 * hour, time - minute), agent("claude1", "idle", time)), /1 running · codex, cursor at work$/);
    // One of the two times is enough, whichever it is.
    for (const acted of [null, time - 5 * hour]) assert.match(await lineOf(agent("codex", "busy", time - minute, acted)), /codex at work$/);
    // The task is open for codex in each of these, but that doesn't prove that it's on it.
    for (const quiet of [agent("codex", "idle", time), agent("codex", "offline", time), agent("codex", null, null), agent("codex", "busy", null, null), agent("codex", "busy", time - 2 * hour)]) assert.match(await lineOf(quiet), /1 running$/);
    // An agent can work without a task on the board. Then nothing next to its name says that nobody does anything.
    const without = async agents => (await draw(view([{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", { agents })] }], "Alex", time))).text;
    const works = await without([agent("claude1", "busy", time)]);
    assert.match(works, /No tasks are running.*No tasks running\|+claude1 at work\|/);
    assert.doesNotMatch(works, /Nothing (is )?running|Nothing on the board yet/);
    assert.match(await without([agent("claude1", "idle", time)]), /No tasks running\|+Nothing on the board yet\|/);
  });

  test("a seat with a task opens and says who gave it, and one without has nothing to open", async () => {
    const seats = async (codex, more = {}) => (await draw(view([{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", { agents: [{ ...agent("codex", "busy", time), ...codex }, agent("cos", "idle", time)], open: [task(1, at(5 * minute))], ...more })] }], "Alex", time), { path: "zone-a/shop" }))
      .find("seat").map(seat => [seat.tag, seat.textContent]);
    assert.deepEqual(await seats(), [["details", "codex||Task 1|claude1 gave it 5 min ago · #1"], ["div", "cos|Free"]]);
    // Only what somebody can open may be cut off.
    assert.deepEqual(html.match(/[^{}\n]+(?=\{[^}]*line-clamp)/g), ["details.seat:not([open]) .two"]);
    assert.deepEqual(await seats({}, { open: [] }), [["div", "codex|Busy"], ["div", "cos|Free"]]);
    // Then the line is about its mail. Who gave the task would say nothing there.
    assert.deepEqual((await seats({ status: "idle", since: time - day, acted_at: time - day, unread_since: time - 40 * minute }))[0], ["div", "codex|Hasn’t picked up its mail for 40 min"]);
  });

  test("the keyboard finds its place again after a refresh, or starts at the top", async () => {
    const shop = open => view([{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", { agents: [agent("claude2", "busy", time), agent("codex", "busy", time)], open })] }], "Alex", time);
    const own = task(1, at(5 * minute)), other = task(2, { ...at(minute), to: "claude2" });
    const after = async (path, pressed, first, second) => {
      let calls = 0;
      const page = await draw(null, { path, answer: () => Response.json(calls++ ? second : first), meanwhile: controls => controls.find(node => node.dataset.at === pressed).focus() });
      assert.ok(calls > 1);
      return page;
    };
    // claude2 has got its first task, so there's one more thing to press before the one of codex.
    const moved = await after("zone-a/shop", "zone-a/shop/seat codex", shop([own]), shop([own, other]));
    assert.deepEqual(moved.find("seat").map(seat => seat.children[0] === moved.focused), [false, true]);
    const gone = await after("zone-a/shop", "zone-a/shop/seat codex", shop([own]), shop([other]));
    assert.equal(gone.focused, gone.main);
    assert.equal((await after("", "zone-a/shop", shop([own]), shop([own, other]))).focused.className, "p");
    // Two things with the same name would take each other's place.
    for (const path of ["", "zone-a/shop"]) {
      const { main } = await draw(shop([own, other]), { path });
      const names = main.all(node => ["button", "summary", "a"].includes(node.tag)).map(node => node.dataset.at);
      assert.ok(names.length > 0 && names.every(Boolean), String(names));
      assert.equal(new Set(names).size, names.length);
    }
  });

  test("mail that nobody picks up shows in both views, and how a task ended is a word of its own", async () => {
    const finished = ["finished", "replaced", "ended"].map((how, i) => ({ ...task(20 + i, at(hour)), closed_at: time - minute, closed_by: "claude1", closed_in: 40, verdict: null, how }));
    const agents = [{ ...agent("codex", "idle", time - day), unread_since: time - 40 * minute }, { ...agent("cos", null, null), unread_since: time - 2 * day }];
    const zones = [{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", { agents, open: [task(1, at(minute)), task(2, { ...at(day), status: "answered" })], answered_total: 6, open_total: 1, finished })] }];
    const all = await draw(view(zones, "Alex", time)), one = await draw(view(zones, "Alex", time), { path: "zone-a/shop" });
    assert.match(all.text, /1 task is running, 2 need a look.*Needs a look\|+1 running, 6 reported, 3 done\|/);
    assert.match(all.text, /Stuck or gone quiet\|cos hasn’t picked up its mail\|shop name\| · \|Unread for 2 days\. The status of cos isn’t known\|codex hasn’t picked up its mail\|shop name\| · \|Unread for 40 min\|/);
    assert.match(one.text, /\|codex\|Hasn’t picked up its mail for 40 min\|cos\|Hasn’t picked up its mail for 2 days\|/);
    assert.match(one.text, /In progress\|1\|Task 1\|.*\|6 reported, not marked as finished\|Task 2\|codex · 24 h ago\|And 5 older ones on the board\.\|Next/);
    assert.match(one.text, /Finished by claude1.*Replaced by claude1.*Ended by claude1/);
    // A result says what it's about, if the reviewer has named it and the board sends it.
    const result = async more => (await draw(view([{ ...zones[0], projects: [demo("shop", { finished: [{ ...finished[0], kind: "review", closed_by: "codex", ...more }] })] }], "Alex", time), { path: "zone-a/shop" })).text;
    assert.match(await result({ verdict: "approved", about: "PR #8" }), /\|Approved by codex: PR #8 · 1 min ago/);
    assert.match(await result({ verdict: "change_first", about: "PR #8" }), /\|claude1 · Changes to PR #8 asked for by codex 1 min ago/);
    for (const about of [null, undefined]) assert.match(await result({ verdict: "approved", about }), /\|Approved by codex · 1 min ago/);
  });

  test("the tag of a project says stuck only if something is stuck", async () => {
    const tagOf = async (task, agents) => (await draw(view([{ id: "zone-a", name: "Work", owner: "Alex", projects: [demo("shop", { agents, open: [task] })] }], "Alex", time))).find("tag")[0].textContent;
    assert.equal(await tagOf(task(1, at(3 * hour)), resting), "Stuck");
    for (const [other, agents] of [[{ started: false }, resting], [{ to: "any" }, resting], [{}, [agent("codex", "busy", time - 3 * hour)]]]) {
      assert.equal(await tagOf(task(1, { ...at(3 * hour), ...other }), agents), "Needs a look");
    }
  });

  test("a tab that's still open after an update never shows old cards as live", async () => {
    const data = view([{ ...work[0], projects: [demo("shop", { agents: resting, open: [task(1, { ...at(3 * day), started: false })],
      finished: [{ ...task(2, { ...at(2 * day), kind: "review" }), closed_at: time - 25 * hour, closed_by: "codex", closed_in: 3, verdict: "change_first" }] })] }], "Alex", time);
    // The page from before December 30, 2026 knows only these states, and stops at any other.
    assert.deepEqual([data.projects[0].state, data.projects[0].doing.length], ["stuck", 2]);
    // The new page with an answer from the Worker before it, for example after a step back.
    const old = JSON.parse(JSON.stringify(data));
    for (const field of ["rounds", "reported", "mail"]) delete old.projects[0][field];
    for (const path of ["", "zone-a/shop"]) assert.match((await draw(old, { path })).text, /Needs a look/);
    // And with one that it can't show at all.
    for (const change of [p => { p.state = "new"; }, p => { delete p.doing; }]) {
      const strange = JSON.parse(JSON.stringify(data));
      change(strange.projects[0]);
      for (const path of ["", "zone-a/shop"]) {
        const page = await draw(strange, { path });
        assert.deepEqual([page.text, page.when], ["The page has changed. Reload it.|Some data is missing", "Not up to date"]);
      }
    }
  });

  test("what's missing comes first, and nothing sounds like all clear", async () => {
    const [shop, garden, attic] = work, down = { ...shop, projects: null };
    const own = await draw(view([down, garden, attic], "Alex", time)), others = await draw(view([shop, { ...garden, projects: null }, attic], "Alex", time));
    assert.deepEqual([own.heading, others.heading], ["Some data is missing", "1 question for you"]);
    assert.match(own.text, /^Work \(Alex\) doesn’t answer\. Its projects are missing here\./);
    assert.match(others.find("other")[0].textContent, /Nothing that this page knows of/);
    const old = await draw(view([{ ...shop, projects: [{ ...shop.projects[0], reported_at: time - 3 * hour }] }], "Alex", time));
    assert.match(old.text, /^shop name \(Alex\) last reported 3 h ago.*At least 1 question for you/);
    const none = await draw(null, { answer: () => new Response("", { status: 403 }) }), failed = await draw(null, { answer: () => new Response("", { status: 500 }) });
    for (const page of [own, none, failed]) assert.doesNotMatch(page.text, /No questions|Nothing open|nothing is stuck|Nothing is stuck/);
    assert.match(none.text, /You aren’t signed in anymore/);
    assert.match((await draw(view([], "Alex", time))).text, /^No zone is set up for this page\..*Some data is missing/);
  });
});

test("the bundled page reads a real board, and refuses everyone who hasn't signed in", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a");
  await request("admin", "/api/projects", { project_id: "demo", name: "Demo", repo: "example/demo" }, 201);
  await request("codex", "/api/projects/demo/agents", { harness: "codex", session_id: crypto.randomUUID(), status: "busy" });
  const post = (from, input) => request(from, "/api/projects/demo/posts", { body: "secret text", ...input }, 201);
  const { id } = await post("claude1", { to: "codex", kind: "task", title: "Build it, see PR #3" });
  await post("codex", { to: "operator", title: "Which one?", body: "The first is cheaper.", reply_to: id });
  await request("poller", "/api/poll");
  async function start(access) {
    const dir = await mkdtemp(join(tmpdir(), "page-test-"));
    await writeFile(join(dir, "wrangler.toml"), `name = "page"\nmain = ${JSON.stringify(resolve("page/worker.ts"))}\ncompatibility_date = "2026-12-01"\n`
      + (access ? '[access.dev]\naud = "x"\n[access.dev.identity]\nemail = "alex@page.test"\n' : "")
      + `[vars]\nZONES = '[{"id":"zone-a","name":"Work","owner":"Alex","url":"${request.origin}"}]'\n`);
    await writeFile(join(dir, ".dev.vars"), `TOKEN_VIEWER_ZONE_A=${request.tokens.viewer}\nUSERS='${env.USERS}'\n`, { mode: 0o600 });
    const child = spawn(resolve("node_modules/.bin/wrangler"), ["dev", "--local", "--port", "0", "--inspector-port", "0"], {
      cwd: dir, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: dir, WRANGLER_SEND_METRICS: "false", CI: "true", NO_COLOR: "1" },
    });
    const exited = new Promise(done => child.once("exit", done));
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) process.kill(-child.pid, "SIGTERM");
      await exited;
      await rm(dir, { force: true, recursive: true, maxRetries: 3 });
    });
    return new Promise((done, fail) => {
      let log = "";
      const read = data => {
        log += data;
        const ready = /Ready on (http:\/\/\S+)/.exec(log);
        if (ready) done(ready[1]);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("exit", () => fail(new Error("Wrangler failed to start: " + log)));
      setTimeout(() => fail(new Error("Wrangler took too long: " + log)), 30_000).unref();
    });
  }
  const [open, closed] = await Promise.all([start(true), start(false)]);
  for (const path of ["/", "/data"]) assert.equal((await fetch(closed + path)).status, 403);
  assert.match(await (await fetch(open)).text(), /<title>Projects<\/title>/);
  let data;
  for (let i = 0; i < 50; i++) {
    data = await (await fetch(open + "/data")).json();
    if (data.projects[0]?.questions.length) break;
    await new Promise(done => setTimeout(done, 100));
  }
  assert.equal(data.projects.length, 1, "The page didn't get the project from the board.");
  const [{ questions: [q], doing: [c], state, agents }] = data.projects;
  assert.deepEqual([state, q.title, q.text, q.part_of], ["asked", "Which one?", "The first is cheaper.", id]);
  assert.deepEqual([c.title, c.by, c.note, c.pr.url], ["Build it, see PR #3", "codex", "queued", "https://github.com/example/demo/pull/3"]);
  assert.deepEqual([data.owners, agents.map(a => a.id)], [[{ name: "Alex", you: true, color: 0, complete: true, silent: [], empty: [], refused: [] }], ["codex", "cos"]]);
  assert.doesNotMatch(JSON.stringify(data), /secret text/);
  assert.ok(!JSON.stringify(data).includes(request.tokens.viewer));
});
