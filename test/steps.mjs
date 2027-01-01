import { lastWord } from "../src/tasks.ts";

// What the steps of a task alone say about it. Its own row has to say the same. What a review came to is the rule itself:
// test/tasks.test.mjs checks that one with examples.
export function rebuilt(steps) {
  const none = { closed_by: null, closed_in: null, closed_how: null, verdict: null, about: null };
  let task = { status: null, claimed_by: null, ...none }, results = [];
  for (const step of steps) {
    const { what, seat, post_id, note } = step;
    const closed = { ...none, status: "done", closed_by: seat, closed_in: post_id, closed_how: what };
    if (what === "given") task = { ...task, status: "open" };
    else if (what === "resumed" || what === "reopened") task = { ...task, ...none, status: "open" };
    else if (what === "reported") task = { ...task, ...none, status: "answered" };
    else if (what === "claimed") task = { ...task, status: "claimed", claimed_by: seat };
    else if (what === "released") task = { ...task, status: "open", claimed_by: null };
    else if (["finished", "replaced", "ended"].includes(what)) task = { ...task, ...closed };
    // By an older version, which didn't note how.
    else if (what === "closed") task = { ...task, ...closed, closed_how: null };
    else if (what === "merged") task = { ...task, ...closed, closed_by: null };
    else if (what === "approved" || what === "change_first") {
      results.push(step);
      const last = lastWord(results);
      if (note !== "open") task = { ...task, ...closed, closed_how: "finished", verdict: last.what, about: last.about };
    } else if (what !== "expired") throw new Error("unknown step: " + what);
    if (["reopened", "finished", "replaced", "ended", "closed"].includes(what)) results = [];
  }
  return task;
}

// Every task whose row says something else than its steps, or than the old columns in posts. An older version would read those.
export function wrongRows(tasks, steps, posts) {
  const same = { status: "status", claimed_by: "claimed_by", claim_epoch: "claim_epoch", rotation: "rotation", lease_expires_at: "lease_expires_at",
    completed_by: "closed_by", closed_in: "closed_in", result: "result", release_reason: "release_reason", updated_at: "news_at" };
  return [
    ...posts.filter(p => p.task === 0 && !tasks.some(t => t.id === p.id)).map(({ id }) => ({ id, wrong: "no task" })),
    ...tasks.flatMap(row => {
      const post = posts.find(p => p.id === row.id), merged = row.closed_how === "merged";
      const said = rebuilt(steps.filter(s => s.task === row.id));
      const is = Object.fromEntries(Object.keys(said).map(key => [key, row[key]]));
      const wrong = merged ? (post.task === row.closed_in ? [] : ["task"]) : Object.keys(same).filter(key => post[key] !== row[same[key]]);
      return [...(JSON.stringify(said) === JSON.stringify(is) ? [] : [{ id: row.id, said, is }]), ...(wrong.length ? [{ id: row.id, wrong }] : [])];
    }),
  ];
}
