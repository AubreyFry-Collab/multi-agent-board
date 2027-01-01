// Local Wrangler entry only. Count every statement on the board and registry,
// including constructor work and calls made directly through ctx.storage.sql.
import { wrongRows } from "./steps.mjs";
import worker, { ProjectBoard as Board, ProjectRegistry as Registry } from "../src/index.ts";

function metered(Base) {
  return class extends Base {
    constructor(ctx, env) {
      const sql = ctx.storage.sql;
      const exec = sql.exec.bind(sql);
      const seen = [];
      sql.exec = (text, ...args) => {
        const cursor = exec(text, ...args);
        seen.push({ text, args, cursor });
        return cursor;
      };
      super(ctx, env);
      // The counters are final only after the caller has consumed the cursor.
      // Explain the exact statements and bindings without counting the plans.
      this.drainRows = explain => seen.splice(0).map(({ text, args, cursor }) => ({
        sql: text.replace(/\s+/g, " ").trim(),
        read: cursor.rowsRead,
        written: cursor.rowsWritten,
        plan: explain ? exec("EXPLAIN QUERY PLAN " + text, ...args).toArray().map(row => row.detail) : undefined,
      }));
    }

    drain(explain = false) { return this.drainRows(explain); }
  };
}

export class ProjectRegistry extends metered(Registry) {
  drainProjects(ids) {
    const registry = this.drain();
    const names = ids.map(id => this.lookup(id).board_name);
    this.drain(); // Exclude only the test harness's address lookups.
    const { reports } = this;
    this.reports = 0;
    return { registry, names, reports };
  }

  // With ask, the next poll has to ask every board, as if nothing was kept. The Worker itself never does that.
  asking = false;
  activeBoards() {
    const boards = super.activeBoards();
    return this.asking ? boards.map(board => ({ ...board, wakes: null })) : boards;
  }
  poll(ask = false) {
    this.asking = ask;
    try { return super.poll(); } finally { this.asking = false; }
  }

  // As if a version from before 1.9.0 had written all the reports.
  outdate() { this.ctx.storage.sql.exec("UPDATE projects SET overview = json_remove(overview, '$.version')"); }

  // Lose the next reports, as if the connection broke.
  reports = 0;
  lost = 0;
  lose(count) { this.lost = count; }
  report(...args) {
    this.reports++;
    if (this.lost > 0) {
      this.lost--;
      throw new Error("private detail");
    }
    return super.report(...args);
  }
}

export class ProjectBoard extends metered(Board) {
  // Per 100 posts, send 15 to each worker, 10 to CoS, 20 to all and finish 10 grabs.
  seed(count) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec(`
      WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?)
      INSERT INTO posts (author, "to", body, kind, status, completed_by, created_at, updated_at)
      SELECT 'codex', CASE i % 10
        WHEN 0 THEN 'any' WHEN 1 THEN 'cos' WHEN 2 THEN 'all' WHEN 3 THEN 'all'
        ELSE CASE i % 4 WHEN 0 THEN 'claude1' WHEN 1 THEN 'claude2' WHEN 2 THEN 'codex' ELSE 'cursor' END
      END, 'history ' || i, 'note', iif(i % 10 = 0, 'done', 'open'), iif(i % 10 = 0, 'codex', NULL), ?, ?
      FROM seq`, count, now, now);
    sql.exec(`INSERT OR REPLACE INTO reads (agent_id, last_read_seq)
      SELECT agent_id, (SELECT MAX(id) FROM posts) FROM agents`);
    this.changed(); // These rows didn't come through the board, so it has to hear of them.
    return sql.exec("SELECT COUNT(*) AS n FROM posts").one().n;
  }

  // For what an older Worker leaves behind.
  exec(text) { this.ctx.storage.sql.exec(text); }

  history() {
    const all = table => this.ctx.storage.sql.exec("SELECT * FROM " + table).toArray();
    return { tasks: all("tasks"), steps: all("steps ORDER BY task, n"), old: all("posts WHERE task = 0 OR id IN (SELECT id FROM tasks)") };
  }

  tables() { return this.ctx.storage.sql.exec("SELECT name FROM sqlite_master ORDER BY name").toArray().map(({ name }) => name); }

  // Wait until the report to the registry is through, so that it's never measured by chance.
  async settle() {
    while (this.reporting) await scheduler.wait(5);
  }

  // Move posts, leases and offer windows into the past without releasing any claims.
  elapse(ms) {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE posts SET created_at = created_at - ?", ms);
    sql.exec("UPDATE tasks SET lease_expires_at = lease_expires_at - ? WHERE status = 'claimed'", ms);
    sql.exec("UPDATE offers SET starts_at = starts_at - ?, ends_at = ends_at - ?", ms, ms);
    this.changed();
  }

  setSlots(id, slots) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM offers WHERE post_id = ?", id);
    for (const [agent, start, end] of slots) {
      sql.exec("INSERT INTO offers VALUES (?, ?, ?, ?)", id, agent, now + start, now + end);
    }
    this.changed();
  }

  // Replay inside the object so comparing every step needs no network round trips.
  // Both implementations see the same clock at every step.
  replay(project_id, seed, seats) {
    const realNow = Date.now;
    let now = realNow();
    let state = seed;
    const random = () => {
      state = state + 0x6D2B79F5 | 0;
      let x = Math.imul(state ^ state >>> 15, 1 | state);
      x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x;
      return ((x ^ x >>> 14) >>> 0) / 4294967296;
    };
    const pick = list => list[Math.floor(random() * list.length)];
    const status = () => pick(["idle", "idle", "busy", "offline"]);
    const grabs = [];
    const seen = { steps: 0, targeted: 0, open_grab_offers: 0, escalations: 0, quiet: 0, kept: 0 };
    this.quietWakes = 0;
    const answer = () => {
      const { targeted, open_grab_offers, escalations, revision, changes_at } = this.pending(project_id);
      return { feed: { targeted, open_grab_offers, escalations }, revision, changes_at };
    };
    let kept = answer();
    Date.now = () => now;
    try {
      for (let step = 0; step < 400; step++) {
        const roll = random();
        const seat = pick(seats);
        if (roll < 0.14) {
          this.register(seat, {
            harness: seat.startsWith("claude") ? "claude" : seat, replace: true, status: status(),
            session_id: seat === "codex" ? "12345678-1234-1234-1234-1234567890ab" : "session_" + seat,
          });
        } else if (roll < 0.26) {
          this.heartbeat(seat, { status: status() });
        } else if (roll < 0.52) {
          const to = pick([...seats, ...seats, "all", "any", "any", "any"]);
          const wake = to === "any" ? undefined : pick([undefined, undefined, true, false]);
          const { data } = this.post(seat, { to, body: "step " + step, wake });
          if (to === "any") grabs.push({ post_id: data.id });
        } else if (roll < 0.66) {
          this.read(seat, { limit: 1 + Math.floor(random() * 100) });
        } else if (roll < 0.78 && grabs.length) {
          const grab = pick(grabs);
          const result = this.claim(seat, { post_id: grab.post_id, lease_seconds: 30 + Math.floor(random() * 90) });
          if (result.status === 200) Object.assign(grab, { holder: seat, claim_epoch: result.data.claim_epoch });
        } else if (roll < 0.86 && grabs.some(g => g.holder)) {
          const grab = pick(grabs.filter(g => g.holder));
          this.finish(grab.holder, pick(["complete", "release", "release"]), grab);
        } else if (roll < 0.89 && grabs.length) {
          this.forceRelease(pick(grabs).post_id);
        } else if (roll < 0.97) {
          now += Math.floor(random() * 150000);
        } else {
          // Only quiet posts are left for this seat, and the time goes to just before or just after they wake it.
          while (this.read(seat, { limit: 100 }).data.has_more);
          for (let i = 0; i < 2; i++) this.post(pick(seats), { to: seat, body: `quiet ${step} ${i}`, wake: false });
          now += pick([-1, 0, 1, 30_000]) + 15 * 60_000;
        }

        // What the board has said holds until its next change or the moment that it names, down to the last millisecond.
        const holds = () => {
          const { revision, ...said } = answer();
          if (revision !== kept.revision) return true;
          return JSON.stringify(said) === JSON.stringify({ feed: kept.feed, changes_at: kept.changes_at });
        };
        if (kept.changes_at === null || now < kept.changes_at) {
          seen.kept++;
          if (!holds()) return { step, actual: answer(), expected: kept };
        }
        if (kept.revision !== this.setting("revision") || (kept.changes_at !== null && now >= kept.changes_at)) kept = answer();
        const at = now;
        now = kept.changes_at === null ? now + 600000 : kept.changes_at - 1;
        if (!holds()) return { step, actual: answer(), expected: kept };
        now = at;

        const actual = { feed: answer().feed, offers: this.currentOffers() };
        const offers = this.originalOffers();
        const expected = { feed: this.originalPending(project_id, offers), offers };
        if (JSON.stringify(actual) !== JSON.stringify(expected)) return { step, actual, expected };
        // The overview says since when mail has been waiting. So it has to name the same agents.
        const waiting = this.overview().agents.filter(a => a.unread_since !== null && a.unread_since <= now).map(a => a.agent_id).sort();
        const woken = expected.feed.targeted.map(w => w.agent_id);
        if (JSON.stringify(waiting) !== JSON.stringify(woken)) return { step, actual: waiting, expected: woken };
        seen.steps++;
        for (const kind of ["targeted", "open_grab_offers", "escalations"]) seen[kind] += expected.feed[kind].length > 0;
        this.drain();
      }
      seen.quiet = this.quietWakes;
      const { tasks, steps, old } = this.history(), wrong = wrongRows(tasks, steps, old);
      if (wrong.length) return { actual: wrong, expected: [] };
      seen.expired = steps.filter(s => s.what === "expired").length;
      return seen;
    } finally {
      Date.now = realNow;
    }
  }

  // Frozen offer query from before the polling change, run against the same storage.
  originalOffers() {
    const agents = new Map(this.agents().map(a => [a.agent_id, a]));
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec(
      "SELECT id, rotation FROM tasks"
      + " WHERE holder = 'any' AND (status = 'open' OR (status = 'claimed' AND lease_expires_at <= ?))"
      + " ORDER BY id", now).toArray();
    const eligible = id => { const a = agents.get(id); return !!a && this.eligible(a); };
    return rows.map(({ id, rotation }) => {
      const slots = this.ctx.storage.sql.exec(
        "SELECT agent_id, starts_at, ends_at FROM offers WHERE post_id = ? ORDER BY starts_at, ends_at", id).toArray();
      const idx = slots.findIndex(s => s.starts_at <= now && now < s.ends_at);
      let offeree = null;
      if (idx >= 0) {
        for (let i = idx; i < slots.length; i++) {
          if (eligible(slots[i].agent_id)) {
            offeree = slots[i].agent_id;
            break;
          }
        }
      }
      return { id, offeree, rotation };
    });
  }

  originalPending(project_id, offers) {
    const agents = this.agents();
    const wake = (kind, agent_id, max_post_seq) => {
      const agent = agents.find(a => a.agent_id === agent_id);
      return {
        kind, project_id, agent_id, max_post_seq, ...activation(agent_id),
        session_id: agent?.session_id ?? null,
        status: agent?.status ?? null,
        updated_at: agent?.updated_at ?? null,
      };
    };
    // The rule for wakes in plain words, over every post: to one agent unless it's quiet,
    // and to all only with the switch, for everyone with a seat but its author. cos counts as gone if it's offline.
    // If there's none of those,
    // the oldest unread quiet post counts once it's 15 minutes old.
    const { sql } = this.ctx.storage;
    const cursors = Object.fromEntries(sql.exec("SELECT * FROM reads").toArray().map(r => [r.agent_id, r.last_read_seq]));
    const posts = sql.exec('SELECT id, author, "to", wake, created_at FROM posts ORDER BY id').toArray();
    const targeted = [...new Set([...agents.map(a => a.agent_id), "cos"])].sort().flatMap(agent_id => {
      const last_read_seq = cursors[agent_id] ?? 0;
      const seated = agent_id !== "cos" || agents.some(a => a.agent_id === "cos" && a.status !== "offline");
      const newest = posts.findLast(({ id, author, to, wake }) => id > last_read_seq
        && (to === agent_id ? wake !== 0 : to === "all" && wake === 1 && author !== agent_id && seated));
      const quiet = posts.find(({ id, to, wake }) => id > last_read_seq && to === agent_id && wake === 0);
      const due = newest ?? (quiet && Date.now() - quiet.created_at >= 15 * 60_000 ? quiet : undefined);
      if (due === quiet && due) this.quietWakes = (this.quietWakes ?? 0) + 1;
      return due ? [{ ...wake("targeted", agent_id, due.id), last_read_seq }] : [];
    });
    const open_grab_offers = [];
    const escalations = [];
    for (const { id, offeree, rotation } of offers) {
      if (offeree) {
        open_grab_offers.push({ ...wake("open_grab_offer", offeree, id), post_id: id, rotation });
      } else {
        escalations.push({ ...wake("escalation", "cos", id), post_id: id, rotation });
      }
    }
    return { targeted, open_grab_offers, escalations };
  }
}

function activation(agent_id) {
  if (agent_id === "claude1") return { harness: "claude", account: "1" };
  if (agent_id === "claude2") return { harness: "claude", account: "2" };
  return { harness: agent_id, account: null };
}

const names = new Map();

export default {
  async fetch(request, env, ctx) {
    const match = /^\/metered\/([a-z]+)$/.exec(new URL(request.url).pathname);
    if (!match) return worker.fetch(request, env, ctx);
    const { id, ids, explain, count, post, slots, seed, seats, ms, text, args, ask } = await request.json();
    const projects = env.REGISTRY.getByName("registry");
    if (match[1] === "drain") {
      const { registry, names, reports } = await projects.drainProjects(ids);
      const boards = {};
      for (const [i, name] of names.entries()) boards[ids[i]] = await env.BOARD.getByName(name).drain(explain);
      return Response.json({ registry, boards, reports });
    }
    if (match[1] === "poll") return Response.json(await projects.poll(ask));
    if (match[1] === "lose") return Response.json(await projects.lose(count) ?? null);
    if (match[1] === "outdate") return Response.json(await projects.outdate() ?? null);
    if (match[1] === "address") return Response.json((await projects.lookup(id)).board_name);
    if (match[1] === "report") return Response.json(await projects.report(...args) ?? null);
    if (match[1] === "settle") {
      // Look each address up only once, because the lookup counts as a row of the registry, too.
      for (const project of ids) {
        if (!names.has(project)) names.set(project, (await projects.lookup(project)).board_name);
        await env.BOARD.getByName(names.get(project)).settle();
      }
      return Response.json({ ok: true });
    }
    const board = env.BOARD.getByName(["replay", "tables", "erased"].includes(match[1]) ? id : (await projects.lookup(id)).board_name);
    switch (match[1]) {
      case "exec": await board.exec(text); break;
      case "tables": return Response.json(await board.tables());
      case "history": case "erased": return Response.json(await board.history());
      case "seed": return Response.json(await board.seed(count));
      case "elapse": await board.elapse(ms); break;
      case "slots": await board.setSlots(post, slots); break;
      case "replay": return Response.json(await board.replay(id, seed, seats));
      default: return new Response(null, { status: 404 });
    }
    return Response.json({ ok: true });
  },
};
