import { DurableObject } from "cloudflare:workers";
import { isAgent, type AgentId } from "./auth";
import { error, inTime, overviewLimits, readLimits, reply, type Args, type Env, type GuestPost, type Overview, type Reply, type Wakes } from "./contract";
import type { Reported } from "./registry";
import { boardNotice, version } from "./releases";
import { isBot, isGuest, type Bot } from "./rules.mjs";
import { validSession } from "./sessions.mjs";
import { isReview, isTask, isWork, lastWord, place, resultIn, type Card } from "./tasks";

type Agent = {
  agent_id: AgentId;
  harness: string;
  session_id: string | null;
  account: string | null;
  status: string;
  updated_at: number;
  // When the status last changed, and when the agent last posted or read something new.
  status_since: number | null;
  acted_at: number | null;
};
type Post = {
  id: number;
  author: AgentId;
  to: string;
  body: string;
  title: string | null;
  kind: string;
  reply_to: number | null;
  status: "open" | "claimed" | "answered" | "done";
  claimed_by: AgentId | null;
  completed_by: AgentId | null;
  claim_epoch: number;
  rotation: number;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
};
// A post to one agent wakes it, and a post to all wakes nobody. The column wake holds only
// what differs from that: 0 for a quiet post to one agent, which wakes it only if it's still
// unread after quietMs, 1 for a post to all that wakes
// everyone but its author. Every other post has NULL, also one stored by an older Worker.
// task says which task the post belongs to, see tasks.ts, and done what it said about it.
type Row = Post & { wake: 0 | 1 | null; task: number | null; done: 0 | 1 | null };
// A task has a row of its own, with the number of the post that it began with. holder is a seat, any or operator.
// NULL is kept free for work that nobody has been told about yet, and told_in is the post that told the holder.
type Task = {
  id: number; giver: AgentId; holder: string | null; kind: string; title: string | null; part_of: number | null; told_in: number | null;
  status: Post["status"]; given_at: number; news_at: number;
  closed_by: AgentId | null; closed_in: number | null; closed_how: "finished" | "replaced" | "ended" | "merged" | null;
  claimed_by: AgentId | null; claim_epoch: number; rotation: number; lease_expires_at: number | null;
  result: string | null; release_reason: string | null; verdict: "approved" | "change_first" | null; about: string | null;
};
// What has happened to a task, one row for each step. Rows are only added. What the task's own row says about its status
// and its result follows from them.
type Step = {
  what: "given" | "claimed" | "released" | "expired" | "reported" | "resumed" | "reopened" | "closed" | "merged" | NonNullable<Task["closed_how"] | Task["verdict"]>;
  seat: string | null; post_id?: number; about?: string | null; revision?: string | null; note?: string; at?: number;
};
const unfinished = { closed_by: null, closed_in: null, closed_how: null, verdict: null, about: null } as const;
const asCard = ({ id, giver, holder, kind, status, claimed_by, closed_by }: Task): Card =>
  ({ id, author: giver, to: holder ?? "", kind, status, claimed_by, completed_by: closed_by });

// A message with what its task says, if it is one. For the agents, a post looks as it did before tasks had a table.
const message = 'id, author, "to", body, title, kind, reply_to, wake, task, done, created_at';
const whole = `SELECT ${message.replace(/(^|, )/g, "$1p.")}, COALESCE(t.status, 'open') AS status, t.claimed_by,
  COALESCE(t.claim_epoch, 0) AS claim_epoch, COALESCE(t.rotation, 1) AS rotation, t.lease_expires_at, t.closed_by AS completed_by,
  t.result, t.release_reason, COALESCE(t.news_at, p.created_at) AS updated_at FROM posts p LEFT JOIN tasks t ON t.id = p.id AND p.task = 0`;

// Nobody reads these columns anymore. They stay, and step() keeps them right, until we no longer need to go back to a
// version that has its tasks here.
const old = `status TEXT NOT NULL DEFAULT 'open', claimed_by TEXT, claim_epoch INTEGER NOT NULL DEFAULT 0, rotation INTEGER NOT NULL
  DEFAULT 1, lease_expires_at INTEGER, completed_by TEXT, result TEXT, release_reason TEXT, updated_at INTEGER NOT NULL, closed_in INTEGER`;

// What the board shows of a stored post. A post that follows the rule looks as it always did.
function shown({ wake, task, done, ...post }: Row) {
  return wake === null ? post : { ...post, wake: wake === 1 };
}

// The same post sent again within this time is a repeat, such as after a lost answer. The
// search for it ends after the board's newest posts, so an agent that posts in a loop can't
// make each post cost more than the one before.
const repeatMs = 5 * 60_000;
const repeatPosts = 50;

// Quiet means "not right now", never "maybe never": after this time, an unread quiet post wakes its agent.
const quietMs = 15 * 60_000;

// All that a bot's tools can call.
export type BotCall = "read" | "open" | "post" | "claim" | "finish" | "heartbeat" | "listAgents";

// Each post of a guest wakes the one who leads, who has 20 wakes an hour for all mail. So after some posts by all guests within an hour, the
// next ones are quiet: they arrive, but a little later. Only a flood by one guest is refused. In our busiest hours, one agent sent 15.
const guestPosts = { loud: 15, most: 60 };
const guestHint = "The guests of this project have sent a lot in this hour, so this one doesn't wake the one who leads right away. It's stored and gets read a little later. Don't send it again.";

// Who is woken by a loud post to all: everyone with a seat, apart from guests (see wakes()), which couldn't read it. cos has no seat in a
// project that it only watches, and signs off from one by going offline.
const hearsAll = (agent_id: string, status: string | null) => agent_id !== "cos" || (status ?? "offline") !== "offline";

// The version of the tables. A board can also name the lowest version that may open it (needs). A Worker that's older
// than that shows and changes nothing on it, because it doesn't understand it.
const structure = 1;

// The board reports to its zone at least this often, even if it knows of no change. That also covers what
// an older Worker changed in the meantime, because that one doesn't count its changes.
const reportMs = 60 * 60_000;

// A task that was only answered looks unfinished to everybody. The author of the answer knows best, and is here right now.
// The answer has already woken the giver, so the word that's missing can be quiet.
const finishHint = "The task isn't marked as finished. If this finishes it, reply to it once more with done: true and wake: false. One word is enough.";

// The other side forgets more easily: whoever gave a task, and has just sent the next one.
const nextTaskHint = "Your new post is a task of its own, so the one that you replied to is still open. If the new one replaces it, or if it's finished, reply to it once more with done: true and wake: false, and send that to the agent named in to. One word is enough.";

// Whoever gave a task hears with a read that it was answered and has been lying there since, and the one who leads that the plan is
// behind. At most once a day, because the board can't know if either of them is right as it is.
const dayMs = 24 * 60 * 60_000;
const behind = 5;
const givenHint = "You gave these tasks. They were answered, and nothing has happened to them for a day. If one is finished, reply to it with done: true and wake: false, and send that to the agent named in to. If it isn't, tell that agent what's missing. You hear this at most once a day.";

// A stop has to reach cos in every project, and whoever sends one is in a hurry.
const offlineHint = "A loud post to all is still unread, and it won't wake you here anymore. Read the board now. It could be a stop.";
const loudHint = "cos has no seat here, so this didn't wake it. If it's a stop, or if cos has to know it for another reason, write to cos, too.";

// By whole characters, so the cut never leaves half an emoji. The mark counts, too.
function cut(text: string, max: number) {
  const characters = [...text];
  return characters.length <= max ? text : characters.slice(0, max - 1).join("") + "…";
}

// A read is budgeted in bytes of serialized JSON, not characters: a text field of
// 16,384 characters can take several times that many bytes.
const utf8 = new TextEncoder();
const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;
// Room kept for a read response's own keys, brackets and counters.
const envelopeBytes = 128;

// What an agent's own read says about a post that it only needs to know about: another
// agent's mail, or its own post. It opens the post by ID if it needs the text.
function shortPost({ id, author, to, kind, title, body, reply_to }: Post) {
  // The u flag counts whole characters, so the cut never leaves half an emoji.
  const first_line = /\S.{0,99}/u.exec(body)?.[0];
  return {
    id, author, to, kind, title, first_line, ...(reply_to !== null && { reply_to }),
    body: null, body_omitted: true, body_chars: body.length,
  };
}

// An offered post as a read can list it: whole, or without its long text. The sizes
// include the comma that follows an entry, and short is never the larger form.
type Offer = { full: object; short: object; fullBytes: number; shortBytes: number };

// Chooses what a read lists from the reader's first offers within a byte budget. As
// many as fit without their long text are listed, and always the first, so that the
// reader can work through them. The room left gives that text back in post ID order.
function fitOffers(candidates: Offer[], budget: number) {
  // The array's own brackets count too.
  let room = budget - 2;
  let count = 0;
  for (const { shortBytes } of candidates) {
    if (count > 0 && shortBytes > room) break;
    room -= shortBytes;
    count++;
  }
  const offers = candidates.slice(0, count).map(({ full, short, fullBytes, shortBytes }) => {
    if (fullBytes - shortBytes > room) return short;
    room -= fullBytes - shortBytes;
    return full;
  });
  return { offers, bytes: budget - room };
}

// The two times are for the overview. What the board says about an agent stays as it was.
function publicAgent<T extends Agent>({ status_since, acted_at, ...agent }: T) {
  return agent;
}

function activation(agent_id: AgentId) {
  if (agent_id === "claude1") return { harness: "claude", account: "1" };
  if (agent_id === "claude2") return { harness: "claude", account: "2" };
  return { harness: isBot(agent_id) ? "bot" : agent_id, account: null };
}

function sameSessionId(harness: string, a: string, b: string) {
  return harness === "codex" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export class ProjectBoard extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly windowMs: number;
  private readonly staleMs: number;

  // A later version has changed this board in a way that this one doesn't understand. It can still be archived and deleted.
  private locked = false;
  private check() {
    if (this.locked) throw new Error("newer_structure");
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const seconds = Number(env.OFFER_WINDOW_SECONDS);
    this.windowMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 90) * 1000;
    const stale = Number(env.AGENT_STALE_SECONDS);
    this.staleMs = (Number.isFinite(stale) && stale > 0 ? stale : 1800) * 1000;
    this.ensureSchema();
  }

  private ensureSchema() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.locked = this.setting("needs") > structure;
    if (this.locked) return;
    // Every version before leaves this index, also if one of them ran again after this one.
    const before = this.sql.exec("PRAGMA index_info(by_status)").toArray().length > 0;
    if (this.setting("structure") >= structure && !before) return;
    const used = this.sql.exec("PRAGMA table_info(posts)").toArray().length > 0;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS agents (
          agent_id TEXT PRIMARY KEY, harness TEXT NOT NULL, account TEXT, session_id TEXT, status TEXT NOT NULL,
          capabilities TEXT NOT NULL, updated_at INTEGER NOT NULL, status_since INTEGER, acted_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS reads (agent_id TEXT PRIMARY KEY, last_read_seq INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, "to" TEXT NOT NULL, body TEXT NOT NULL,
          title TEXT, kind TEXT NOT NULL, reply_to INTEGER REFERENCES posts(id), wake INTEGER, task INTEGER, done INTEGER,
          created_at INTEGER NOT NULL,
          ${old}
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY REFERENCES posts(id), giver TEXT NOT NULL, holder TEXT, kind TEXT NOT NULL, title TEXT,
          part_of INTEGER, told_in INTEGER, status TEXT NOT NULL DEFAULT 'open', given_at INTEGER NOT NULL, news_at INTEGER NOT NULL,
          closed_by TEXT, closed_in INTEGER, closed_how TEXT, claimed_by TEXT, claim_epoch INTEGER NOT NULL DEFAULT 0,
          rotation INTEGER NOT NULL DEFAULT 1, lease_expires_at INTEGER, result TEXT, release_reason TEXT, verdict TEXT, about TEXT
        );
        CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks (status, news_at);
        CREATE INDEX IF NOT EXISTS tasks_for_operator ON tasks (status, news_at) WHERE holder = 'operator';
        CREATE INDEX IF NOT EXISTS tasks_for_any ON tasks (status, lease_expires_at) WHERE holder = 'any';
        CREATE TABLE IF NOT EXISTS steps (
          task INTEGER NOT NULL REFERENCES tasks(id), n INTEGER NOT NULL, at INTEGER NOT NULL, seat TEXT, what TEXT NOT NULL,
          post_id INTEGER, about TEXT, revision TEXT, note TEXT, PRIMARY KEY (task, n)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS offers (
          post_id INTEGER NOT NULL REFERENCES posts(id), agent_id TEXT NOT NULL,
          starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, PRIMARY KEY (post_id, agent_id)
        );
      `);
      // A board from before keeps its messages with their numbers.
      for (const [table, ...names] of [["posts", "rotation", "wake", "task", "done", "closed_in"], ["agents", "status_since", "acted_at"]]) {
        const there = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(({ name }) => name);
        for (const name of names) if (!there.includes(name)) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} INTEGER`);
      }
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS by_wake ON posts ("to", wake, id);
        DROP INDEX IF EXISTS by_recipient; DROP INDEX IF EXISTS by_status; DROP INDEX IF EXISTS by_task;
      `);
      if (used) this.takeOver();
      this.sql.exec("INSERT OR REPLACE INTO settings VALUES ('structure', ?)", String(structure));
    });
    // The zone still knows the offers and tasks from before.
    if (used) this.changed();
  }

  // Tasks from a version that kept them in posts: all of them, with everything that it noted, and what it has changed after
  // we went back to it for a while. What it never noted, such as when a task was reported or how somebody else closed it,
  // stays unknown. This goes away together with the old columns.
  private takeOver() {
    // What the reviewers have said in finished reviews. In one pass for all of them, because posts have no index for it. A
    // result in a post to any isn't a part of the review, because that post is a task itself. But it answers it.
    const said = new Map<number, (Step & { about: string | null })[]>();
    for (const post of this.sql.exec<Row>(`
      SELECT p.id, q.id AS task, p.author, p.kind, substr(p.body, 1, 1000) AS body FROM posts p LEFT JOIN posts r ON r.id = p.reply_to
        CROSS JOIN posts q ON q.id = iif(p.task <> 0, p.task, iif(r.task = 0, r.id, r.task))
      WHERE p.task IS NOT NULL AND q.status = 'done' AND q."to" = p.author AND q.kind IN ('review', 'run_sheet')`)) {
      const result = resultIn(post);
      if (result) said.set(post.task!, [...said.get(post.task!) ?? [], { ...result, seat: post.author, post_id: post.id }]);
    }
    // A post to any is always a task. For the others, that version says if it's one, or if it has become a part of another.
    this.sql.exec("UPDATE posts SET task = 0 WHERE \"to\" = 'any' AND task IS NOT 0");
    for (const { id, task } of this.sql.exec<{ id: number; task: number }>(`
      SELECT p.id, p.task FROM tasks t JOIN posts p ON p.id = t.id WHERE p.task <> 0 AND t.closed_how IS NOT 'merged'`).toArray()) this.merge(id, task, null);
    const tasks = this.sql.exec<{ id: number; known: Task["status"] | null }>(`
      SELECT p.id, t.status AS known FROM posts p LEFT JOIN tasks t ON t.id = p.id
      WHERE p.task = 0 AND (t.id IS NULL OR p.updated_at > t.news_at OR t.verdict IS NOT NULL OR t.closed_how = 'merged') ORDER BY p.id`).toArray();
    for (const { id, known } of tasks) {
      this.sql.exec(`
        INSERT INTO tasks (id, giver, holder, kind, title, part_of, told_in, status, given_at, news_at, closed_by, closed_in,
            claimed_by, claim_epoch, rotation, lease_expires_at, result, release_reason)
          SELECT p.id, p.author, p."to", p.kind, p.title, iif(q.task = 0, q.id, q.task), p.id, p.status, p.created_at, p.updated_at, p.completed_by, p.closed_in,
            p.claimed_by, p.claim_epoch, COALESCE(p.rotation, 1), p.lease_expires_at, p.result, p.release_reason
          FROM posts p LEFT JOIN posts q ON q.id = p.reply_to WHERE p.id = ?
        ON CONFLICT (id) DO UPDATE SET (status, news_at, closed_by, closed_in, claimed_by, claim_epoch, rotation, lease_expires_at, result, release_reason)
          = (excluded.status, excluded.news_at, excluded.closed_by, excluded.closed_in, excluded.claimed_by, excluded.claim_epoch, excluded.rotation,
            excluded.lease_expires_at, excluded.result, excluded.release_reason)`, id);
      const { giver, holder, given_at, news_at, status, claimed_by, closed_by, closed_in } = this.task(id)!;
      const add = (step: Step, at = news_at) => this.note(id, { ...step, note: "older version" }, at);
      if (known === null) add({ what: "given", seat: giver, post_id: id }, given_at);
      else if (status === "open" && status !== known) add({ what: holder === "any" ? "released" : "reopened", seat: null });
      if (claimed_by) add({ what: "claimed", seat: claimed_by });
      if (status === "answered") add({ what: "reported", seat: holder });
      // The result comes along only if it's clear: it closed the review, and the reviewer has said nothing else in it.
      const results = said.get(id) ?? [], end = results.find(r => r.post_id === closed_in);
      const result = end && results.every(r => r.what === end.what && r.about === end.about) ? end : null;
      const closed_how = status !== "done" ? null : ["any", "operator", closed_by].includes(holder) ? "finished"
        : closed_in !== null && this.get(closed_in)?.task === 0 ? "replaced" : null;
      if (status === "done") add(result ?? { what: closed_how ?? "closed", seat: closed_by, post_id: closed_in ?? undefined });
      this.sql.exec("UPDATE tasks SET closed_how = ?, verdict = ?, about = ? WHERE id = ?", closed_how, result?.what ?? null, result?.about ?? null, id);
    }
  }

  // Counts the changes that the overview or the poll can show, in the same step that saves the change. The number lives
  // in the database, because Cloudflare removes a quiet board from memory after ten seconds.
  private changed(actor?: AgentId) {
    this.sql.exec("INSERT INTO settings VALUES ('revision', '1') ON CONFLICT (key) DO UPDATE SET value = value + 1");
    if (actor) this.sql.exec("UPDATE agents SET acted_at = ? WHERE agent_id = ?", Date.now(), actor);
    this.ctx.waitUntil(this.report());
  }

  private setting(key: string) {
    return Number(this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value ?? 0);
  }

  // One report at a time, and another one if something changed on the way. A report that fails changes no
  // answer: an alarm repeats it after 2 seconds. If that fails, too, or if the board restarts before it knows that its
  // report failed, the registry's next regular question finds out (checkMs in wakes.ts).
  private reporting = false;
  // Up to which change the registry has confirmed a report. After a restart, only what the registry says counts.
  private heard = 0;
  // A change has to arrive soon, so it sets an alarm if its report fails. A repair needs none, because the registry
  // already has the answer for the poll and asks again within a minute. But a change can join such a repair, so this
  // holds until a report has gone through.
  private urgent = false;
  private async report(change = true) {
    if (change) this.urgent = true;
    try {
      await this.send();
    } catch {
      // Nothing of a post belongs in a log.
      console.error("overview_report_failed");
      if (this.urgent) await this.ctx.storage.setAlarm(Date.now() + 2000);
    }
  }

  // Only after a report failed. If it fails again, Cloudflare repeats it a few times, with longer and longer waits.
  async alarm() {
    this.urgent = true;
    await this.send();
  }

  private async send() {
    this.check();
    if (this.reporting) return;
    this.reporting = true;
    try {
      // Start after the change is complete, also if it's part of a transaction.
      await null;
      for (let sent = -1, revision = this.setting("revision"); revision !== sent; revision = this.setting("revision")) {
        await inTime(this.env.REGISTRY.getByName("registry").report(this.ctx.id.name!, { revision, newest: this.newest() }, this.overview(), this.wakes()));
        this.heard = sent = revision;
      }
      this.urgent = false;
    } finally {
      this.reporting = false;
    }
  }

  private newest() {
    return this.sql.exec<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM posts").one().id;
  }

  // Called whenever the registry asks, with what it knows. An older registry knows nothing.
  private checkReport({ revision = 0, newest = 0, reported_at = 0, version: by = null }: Partial<Reported>) {
    if (this.reporting) return;
    if (this.setting("revision") > revision) this.ctx.waitUntil(this.report(false));
    // The hourly report is a change of its own, so that the registry takes it. So is the first one after an update: only then
    // can somebody see that the new version still says the same about each task. A report that couldn't be read isn't sent again.
    else if (this.newest() > newest || reported_at < Date.now() - reportMs || (by !== null && by !== version)) this.changed();
  }

  private tasks(status: Post["status"], since: number, limit: number, which = "1", ...values: (string | number)[]) {
    // Otherwise, looking for the few closed questions would read every finished task.
    const index = which === "holder = 'operator'" ? "tasks_for_operator" : "tasks_by_status";
    return this.sql.exec<Task & { holder: string; closed_how: "finished" | "replaced" | "ended" | null }>(`SELECT * FROM tasks INDEXED BY ${index} WHERE status = ? AND news_at > ? AND holder IS NOT NULL AND closed_how IS NOT 'merged' AND (${which}) ORDER BY news_at DESC LIMIT ?`,
      status, since, ...values, limit).toArray();
  }

  // Everything that the zone's overview may show of this board, field by field. No text of a post, except
  // for the question to the operator and the plan, which are written for it.
  private overview(): Overview {
    const { questions, open, finished, finishedMs, counted, question, about, planLines, planLine } = overviewLimits;
    const roster = this.agents();
    const seen = new Map(this.sql.exec<{ agent_id: string; last_read_seq: number }>("SELECT * FROM reads").toArray()
      .map(({ agent_id, last_read_seq }) => [agent_id, last_read_seq]));
    const recently = Date.now() - finishedMs, newest = this.newest();
    // Since when mail has been waiting that should have woken the agent, by the same rules as wakes() below. A quiet
    // post counts from the moment when it starts to wake, so that this can also be a time that hasn't come yet.
    const unreadSince = (agent: string, status: string | null) => {
      const read = seen.get(agent) ?? 0;
      // Nobody here has to look after a guest's mail.
      return read >= newest || isGuest(agent) ? null : this.sql.exec<{ since: number | null }>(`
        SELECT MIN(since) AS since FROM (
          SELECT * FROM (SELECT created_at AS since FROM posts WHERE "to" = ?1 AND wake IS NULL AND id > ?2 ORDER BY id LIMIT 1)
          UNION ALL SELECT * FROM (SELECT created_at FROM posts WHERE "to" = 'all' AND wake = 1 AND id > ?2 AND author <> ?1 AND ?4 ORDER BY id LIMIT 1)
          UNION ALL SELECT * FROM (SELECT created_at + ?3 FROM posts WHERE "to" = ?1 AND wake = 0 AND id > ?2 ORDER BY id LIMIT 1)
        )`, agent, read, quietMs, Number(hearsAll(agent, status))).one().since;
    };
    const newestFirst = (a: Task, b: Task) => b.id - a.id;
    // SQLite counts a negative limit as none. Open tasks are few, and the total has to be right.
    const unfinished = [...this.tasks("open", 0, -1), ...this.tasks("claimed", 0, -1)].sort(newestFirst);
    const asked = unfinished.filter(p => p.holder === "operator").reverse();
    const waiting = unfinished.filter(p => p.holder !== "operator");
    // The newest ones, however old they are, because nobody has said that they're finished.
    const answered = this.tasks("answered", 0, finished);
    const task = ({ id, title, giver, given_at, part_of }: Task) => ({ id, title, from: giver, created_at: given_at, part_of });
    const end = ({ news_at, closed_by, closed_in }: Task) => ({ closed_at: news_at, closed_by, closed_in });
    const plan = this.get(this.setting("plan"));
    const lines = plan?.body.split("\n").map(line => line.trim().replace(/^[-*•]\s+/, "")).filter(Boolean) ?? [];
    return {
      version, lead: this.lead(name => roster.some(a => a.agent_id === name)),
      agents: [...roster, ...(roster.some(a => a.agent_id === "cos") ? [] : [{ agent_id: "cos" as const, status: null, status_since: null, updated_at: null, acted_at: null }])]
        .map(({ agent_id, status, status_since, updated_at, acted_at }) =>
          ({ agent_id, status, since: status_since, heartbeat_at: updated_at, acted_at, unread_since: unreadSince(agent_id, status) })),
      questions: asked.slice(0, questions).map(p => ({ ...task(p), text: cut(this.get(p.id)!.body, question) })),
      questions_total: asked.length,
      open: [...waiting.slice(0, open), ...answered].map(p => ({
        ...task(p), kind: p.kind, to: p.holder, status: p.status as "open" | "claimed" | "answered",
        started: p.holder === "any" ? p.status === "claimed" : p.told_in !== null && (seen.get(p.holder) ?? 0) >= p.told_in,
        claimed_by: p.claimed_by, lease_expires_at: p.lease_expires_at, news_at: p.news_at,
      })),
      open_total: waiting.length,
      answered_total: answered.length < finished ? answered.length : this.sql.exec<{ n: number }>(`
        SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks WHERE status = 'answered' LIMIT ?)
      `, counted).one().n,
      finished: this.tasks("done", recently, finished, "holder <> 'operator'")
        .map(p => ({ ...task(p), kind: p.kind, to: p.holder, ...end(p), verdict: p.verdict, about: p.about && cut(p.about, about), how: p.closed_how })),
      // On their own, so that no number of finished tasks can push out who closed a question.
      questions_closed: this.tasks("done", recently, finished, "holder = 'operator'").map(p => ({ ...task(p), ...end(p) })),
      plan: plan ? {
        id: plan.id, from: plan.author, created_at: plan.created_at,
        lines: lines.slice(0, planLines).map(line => cut(line, planLine)), lines_total: lines.length,
      } : null,
    };
  }

  // What an agent that goes idle still has open. It costs no extra call, and it reaches exactly the
  // agents that need it.
  private reminder(agent: AgentId) {
    const now = Date.now(), recently = now - overviewLimits.finishedMs;
    // A claim that has expired is on offer again, so it isn't its last holder's anymore.
    const find = (status: Post["status"], since: number) => this.tasks(status, since, -1,
      "holder = ? OR (claimed_by = ? AND lease_expires_at > ?) OR (holder = 'operator' AND giver = ?)", agent, agent, now, agent);
    // What was only answered comes last. Otherwise it would hide what nobody has started.
    const mine = [[...find("open", 0), ...find("claimed", 0)], find("answered", recently)]
      .flatMap(list => list.sort((a, b) => a.id - b.id)).map(({ id, holder, title, status }) => ({ id, to: holder, title, status }));
    return mine.length === 0 ? {} : {
      open_tasks: mine.slice(0, 5), open_tasks_total: mine.length,
      open_tasks_hint: "If one of these is finished, reply to it with done: true. If you've already reported the result, that reply can be quiet (wake: false). Finish one that you claimed with board_complete.",
    };
  }

  purge() {
    // Clear all board data and leave the old address permanently read-only.
    // A single transaction avoids reopening it even if the object restarts
    // between clearing the tables and recording the marker.
    this.ctx.storage.transactionSync(() => {
      // DROP checks the self-referencing foreign key for every post. Index it
      // just for the drop so SQLite doesn't scan all replies for each check.
      this.sql.exec("CREATE INDEX purge_replies ON posts (reply_to) WHERE reply_to IS NOT NULL");
      // Every table, also one that a newer version has added before we went back to this one. The newest goes
      // first, because it can point to one that was there before it. Names with a _ in front belong to the platform.
      for (const { name } of this.sql.exec<{ name: string }>(`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_*' AND name NOT GLOB 'sqlite_*'
          AND name <> 'settings' ORDER BY rowid DESC
      `).toArray()) this.sql.exec(`DROP TABLE "${name.replaceAll('"', '""')}"`);
      this.sql.exec("DELETE FROM settings; INSERT INTO settings VALUES ('archived', '1')");
      this.ensureSchema();
    });
  }

  // "purged" says that nothing is left, because the project is being deleted or already gone. purge() leaves
  // that mark, and archive() leaves the time.
  private archived(): boolean | "purged" {
    this.check();
    const mark = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'archived'").toArray()[0];
    return mark?.value === "1" ? "purged" : mark !== undefined;
  }

  // Recorded before the registry flips, so a mutation that passed the registry check
  // just before the archive still lands on an archived board and is rejected here.
  archive() {
    this.sql.exec("INSERT OR IGNORE INTO settings VALUES ('archived', ?)", String(Date.now()));
    return reply({ ok: true });
  }

  private agents() {
    return this.sql.exec<Agent & { capabilities: string; last_read_seq: number }>(`
      SELECT a.*, COALESCE(r.last_read_seq, 0) AS last_read_seq
      FROM agents a LEFT JOIN reads r USING (agent_id) ORDER BY a.agent_id
    `).toArray().map(row => ({ ...row, capabilities: JSON.parse(row.capabilities) as string[] }));
  }

  private registered(agent: string) { return this.sql.exec("SELECT 1 FROM agents WHERE agent_id = ?", agent).toArray().length > 0; }

  // The only door for a bot. Without a seat, the project doesn't exist for it.
  bot(name: Bot, call: BotCall, args: unknown[]): Reply | Promise<Reply> {
    if (isGuest(name)) return this.guest(name, call, args);
    if (!this.registered(name)) return { ...error(404, "project_not_found"), archived: false };
    return (this as unknown as Record<string, (...args: unknown[]) => Reply>)[call]!(...args);
  }

  // The only door for a guest. During an update, a board can still run the version before this one, which would show a guest
  // every post. That version has no door with this name, so the guest gets an error there.
  guest(name: Bot, call: BotCall, args: unknown[]): Reply {
    if (!this.registered(name)) return { ...error(404, "project_not_found"), archived: false };
    // This is all that a guest may call. Everything else stays closed for it, also what we add later.
    if (call === "read") return this.guestRead(name, args[1] as Args<"board_read">);
    if (call === "open") return this.open(args[0] as number[], undefined, this.forGuest(name));
    if (call === "post") return this.guestPost(name, args[1] as GuestPost);
    return { ...error(403, "forbidden"), archived: false };
  }

  // Who leads this project, if the admin has said so and that one still has a seat. cos is always there.
  private chosen() {
    const name = this.sql.exec<{ value: AgentId }>("SELECT value FROM settings WHERE key = 'lead'").toArray()[0]?.value;
    return name && (name === "cos" || this.registered(name)) ? name : null;
  }
  private lead(here = (name: AgentId) => this.registered(name)): AgentId { return this.chosen() ?? (here("claude1") ? "claude1" : "cos"); }

  // Only the admin says who leads. For claude1, that means as in every other project.
  setLead(name: AgentId) {
    if (this.archived()) return error(409, "project_archived");
    if (name === "claude1") this.sql.exec("DELETE FROM settings WHERE key = 'lead'");
    else if (name !== "cos" && !this.registered(name)) return error(404, "agent_not_registered");
    else this.sql.exec("INSERT OR REPLACE INTO settings VALUES ('lead', ?)", name);
    this.changed();
    return reply({ lead: this.lead() });
  }

  // What a guest may see of a post, or nothing. No other way leads from a post to a guest.
  private forGuest(name: Bot) {
    const sees = (post?: Row) => post && (post.to === name || post.to === "guests" || post.author === name);
    return (post?: Row) => {
      if (!post || !sees(post)) return;
      const { id, author, to, title, body, kind, reply_to, created_at } = post;
      return { id, author, to, title, body, kind, created_at, ...(reply_to && sees(this.get(reply_to)) && { reply_to }) };
    };
  }

  private guestRead(name: Bot, { since_seq, limit = 20, max_bytes }: Args<"board_read">) {
    const archived = this.archived();
    let cursor = this.sql.exec<{ last_read_seq: number }>("SELECT last_read_seq FROM reads WHERE agent_id = ?", name).toArray()[0]?.last_read_seq ?? 0;
    const from = since_seq ?? cursor;
    // Each kind of wake has its own place in the index, so this reads only what is new for the guest. A post to all guests is always quiet.
    const ids = this.sql.exec<{ id: number }>(["?1 AND wake IS NULL", "?1 AND wake = 0", "'guests' AND wake = 0"].map(mail => `SELECT * FROM (SELECT id FROM posts WHERE "to" = ${mail} AND id > ?2 ORDER BY id LIMIT ?3)`)
      .join(" UNION ALL "), name, from, limit + 1).toArray().map(({ id }) => id).sort((a, b) => a - b);
    const { data } = this.open(ids.slice(0, limit), max_bytes, this.forGuest(name));
    const posts = data.posts.filter(post => post.id < (data.did_not_fit[0] ?? Infinity)), last = posts.at(-1);
    if (!archived && last && from <= cursor) cursor = this.advance(name, cursor, last.id);
    return { ...reply({ posts, has_more: ids.length > posts.length, last_read_seq: cursor }), archived };
  }

  private guestPost(name: Bot, post: GuestPost) {
    if (post.reply_to && !this.forGuest(name)(this.get(post.reply_to))) return error(404, "reply_not_found");
    // Not in memory, because a quiet board loses that after ten seconds.
    const now = Date.now(), to = this.lead(), sent = new Map(this.sql.exec<{ key: string; value: string }>("SELECT * FROM settings WHERE key GLOB 'sent:*'").toArray()
      .map(({ key, value }) => [key, (JSON.parse(value) as number[]).filter(at => at > now - 60 * 60_000)]));
    const key = "sent:" + name, mine = sent.get(key) ?? [];
    // The same post again after a lost answer is a repeat, also if the first one was still loud.
    const same = [null, 0].map(wake => this.repeated([name, to, post.body, post.title ?? null, "note", post.reply_to ?? null, wake], now - repeatMs)).find(Boolean);
    if (!same && mine.length >= guestPosts.most) return error(429, "rate_limited");
    // All guests share the wakes of the one who leads, but a flood by one of them doesn't stop the others.
    const quiet = same ? same.wake === 0 : [...sent.values()].flat().length >= guestPosts.loud;
    const { data, status } = this.post(name, { ...post, to, ...(quiet && { wake: false }) });
    if (status === 201) this.sql.exec("INSERT OR REPLACE INTO settings VALUES (?, ?)", key, JSON.stringify([...mine, now]));
    return "id" in data ? reply({ id: data.id, created_at: data.created_at, ...(quiet && { hint: guestHint }) }, status) : { data, status };
  }

  // Only the admin gives a bot its seat, or takes it away. It begins as offline, so it gets no task before it can read,
  // and at the newest post, so it doesn't have to read what was there before, also when it comes back.
  // Taking it away works on an archived board, too. But first, somebody has to settle the open tasks that it has or has
  // given, because nobody could answer it anymore.
  seat(name: Bot, remove = false, force = false) {
    const archived = this.archived();
    if (archived === "purged") return error(404, "project_not_found");
    if (archived && !remove) return error(409, "project_archived");
    if (remove && !this.registered(name)) return error(404, "agent_not_registered");
    const tasks = this.sql.exec<{ id: number; from: string; to: string; title: string | null }>(`
      SELECT id, giver AS "from", holder AS "to", title FROM tasks
      WHERE ? IN (holder, giver) AND status <> 'done' ORDER BY id
    `, name).toArray();
    if (remove && !force && !archived && tasks.length) return reply({ error: "open_tasks", tasks }, 409);
    // Whoever loses the seat or gets a new one doesn't lead. An older version takes away only the seat.
    if (remove || !this.registered(name)) this.sql.exec("DELETE FROM settings WHERE key = 'lead' AND value = ?", name);
    if (remove) this.sql.exec("DELETE FROM agents WHERE agent_id = ?", name);
    else if (!this.registered(name)) {
      const now = Date.now();
      this.sql.exec("INSERT INTO agents (agent_id, harness, status, capabilities, updated_at, status_since) VALUES (?, 'bot', 'offline', '[]', ?, ?)", name, now, now);
      this.sql.exec("INSERT OR REPLACE INTO reads (agent_id, last_read_seq) VALUES (?, ?)", name, this.newest());
    }
    this.changed();
    return reply({ agent_id: name, seat: !remove, open_tasks: tasks });
  }

  listAgents() {
    const archived = this.archived();
    return { ...reply({ agents: this.agents().map(publicAgent), lead: this.lead() }), archived };
  }

  // An agent that can be offered work: idle, not CoS, with a usable session.
  // Sleeping agents cannot heartbeat, so freshness is a preference, not a requirement.
  private eligible(agent: Agent) {
    return agent.agent_id !== "cos" && agent.status === "idle"
      && (agent.harness === "bot" || validSession(agent.harness, agent.session_id));
  }

  private fresh(agent: Agent, now: number) {
    return this.eligible(agent) && agent.updated_at >= now - this.staleMs;
  }

  // Plan windows on writes so a read-only poll can never advance the rotation.
  // Order fresh agents before sleeping ones (each in agent ID order), and place
  // any deprioritized previous holder last so other idle agents get offered first.
  private schedule(post: Post, start: number, deprioritize?: AgentId | null) {
    this.sql.exec("DELETE FROM offers WHERE post_id = ?", post.id);
    const now = Date.now();
    const eligible = this.agents().filter(a => a.agent_id !== post.author && this.eligible(a));
    const others = deprioritize ? eligible.filter(a => a.agent_id !== deprioritize) : eligible;
    const last = deprioritize ? eligible.filter(a => a.agent_id === deprioritize) : [];
    const ordered = [
      ...others.filter(a => this.fresh(a, now)),
      ...others.filter(a => !this.fresh(a, now)),
      ...last,
    ];
    for (const agent of ordered) {
      this.sql.exec("INSERT INTO offers (post_id, agent_id, starts_at, ends_at) VALUES (?, ?, ?, ?)", post.id, agent.agent_id, start, start + this.windowMs);
      start += this.windowMs;
    }
  }

  private updateAvailability(previous: Agent | undefined, agent: Agent) {
    const { agent_id: id, updated_at: now } = agent;
    if (agent.session_id && !sameSessionId(agent.harness, previous?.session_id ?? "", agent.session_id)) {
      this.sql.exec("DELETE FROM settings WHERE key = ?", "notice:" + id);
    }
    if (id === "cos") return;
    if (this.eligible(agent)) {
      if (previous && this.eligible(previous)) return;
      // Append newcomers. The primary key prevents a second window for an agent
      // whose original window already elapsed.
      this.sql.exec(`
        INSERT OR IGNORE INTO offers (post_id, agent_id, starts_at, ends_at)
        SELECT id, ?, start, start + ? FROM (
          SELECT p.id, MAX(?, COALESCE(p.lease_expires_at, p.news_at),
                           COALESCE(MAX(o.ends_at), 0)) AS start
          FROM tasks p INDEXED BY tasks_for_any LEFT JOIN offers o ON o.post_id = p.id
          WHERE p.holder = 'any' AND p.status IN ('open', 'claimed') AND p.giver <> ? GROUP BY p.id
        )
      `, id, this.windowMs, now, id);
      return;
    }
    if (previous?.status !== "idle") return;
    // Remove only the unused part of a departing agent's slot. Later agents
    // keep a full window, even when the first recipient goes busy mid-offer.
    this.sql.exec(`
      UPDATE offers AS later SET
        starts_at = later.starts_at - (leaving.ends_at - MAX(?, leaving.starts_at)),
        ends_at = later.ends_at - (leaving.ends_at - MAX(?, leaving.starts_at))
      FROM offers AS leaving
      WHERE leaving.agent_id = ? AND leaving.ends_at > ? AND later.post_id = leaving.post_id
        AND later.starts_at >= leaving.ends_at
    `, now, now, id, now);
    // Keep the current slot as a record of a turn already taken.
    this.sql.exec("UPDATE offers SET ends_at = ? WHERE agent_id = ? AND starts_at <= ? AND ends_at > ?",
      now, id, now, now);
    this.sql.exec("DELETE FROM offers WHERE agent_id = ? AND starts_at > ?", id, now);
  }

  register(id: AgentId, input: Args<"board_register">) {
    if (this.archived()) return error(409, "project_archived");
    const { harness, account } = activation(id);
    if (input.harness !== harness || (input.account && input.account !== account)) {
      return error(403, "identity_mismatch");
    }
    if (input.session_id !== undefined && !validSession(harness, input.session_id)) {
      return error(400, "invalid_session_id");
    }
    const previous = this.agents().find(a => a.agent_id === id);
    if (
      input.session_id !== undefined
      && previous?.session_id
      && previous.status !== "offline"
      && !sameSessionId(harness, previous.session_id, input.session_id)
      && input.replace !== true
    ) {
      return reply({
        error: "session_already_registered",
        existing_session_id: previous.session_id,
        existing_status: previous.status,
        hint: "Another live session is already registered for this seat. Confirm with the operator, then call board_register again with replace: true to take over the seat.",
      }, 409);
    }
    const now = Date.now();
    this.sql.exec(`
      INSERT INTO agents (agent_id, harness, account, session_id, status, capabilities, updated_at, status_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        status_since = iif(agents.status = excluded.status, agents.status_since, excluded.status_since),
        session_id = COALESCE(excluded.session_id, agents.session_id),
        status = excluded.status, capabilities = excluded.capabilities, updated_at = excluded.updated_at
    `, id, harness, account, input.session_id ?? null, input.status ?? previous?.status ?? "idle",
    JSON.stringify(input.capabilities ?? previous?.capabilities ?? []), now, now);
    const agent = this.agents().find(a => a.agent_id === id)!;
    this.updateAvailability(previous, agent);
    this.changed();
    return reply(publicAgent(agent));
  }

  heartbeat(id: AgentId, input: Args<"board_heartbeat">) {
    if (this.archived()) return error(409, "project_archived");
    const previous = this.agents().find(a => a.agent_id === id);
    if (!previous) return error(404, "agent_not_registered");
    // A bot has none, and one that belongs to somebody else would look as if that session worked here.
    if (input.session_id !== undefined && (previous.harness === "bot" || !validSession(previous.harness, input.session_id))) {
      return error(400, "invalid_session_id");
    }
    this.sql.exec(`
      UPDATE agents SET status_since = iif(status = COALESCE(?1, status), status_since, ?3),
        status = COALESCE(?1, status), session_id = COALESCE(?2, session_id), updated_at = ?3 WHERE agent_id = ?4
    `, input.status ?? null, input.session_id ?? null, Date.now(), id);
    const agent = this.agents().find(a => a.agent_id === id)!;
    this.updateAvailability(previous, agent);
    this.changed();
    // From now on, no loud post to all wakes cos, also not one that has come in just before.
    const missed = id === "cos" && input.status === "offline" && this.sql.exec(`SELECT 1 FROM posts WHERE "to" = 'all' AND wake = 1 AND id > ? AND author <> 'cos' LIMIT 1`, agent.last_read_seq).toArray().length > 0;
    return reply({ ...publicAgent(agent), ...(input.status === "idle" && this.reminder(id)), ...(missed && { hint: offlineHint }) });
  }

  // All or nothing: the message, its task and the step. Otherwise, sending it again after an error would repair nothing.
  post(author: AgentId, p: Args<"board_post">) {
    if (this.archived()) return error(409, "project_archived");
    return this.ctx.storage.transactionSync(() => this.store(author, p));
  }

  private store(author: AgentId, p: Args<"board_post">) {
    // A post to any wakes one free agent at a time until one claims it.
    if (p.to === "any" && p.wake !== undefined) return error(400, "wake_not_allowed_for_any");
    if (p.to === "operator" && p.wake) return error(400, "wake_not_allowed_for_operator");
    if (p.to === "operator" && !p.title?.trim()) return error(400, "question_needs_title");
    if (p.kind === "plan" && (p.to !== "all" || p.wake)) return error(400, "plan_is_a_quiet_post_to_all");
    if (p.done !== undefined && !p.reply_to) return error(400, "done_needs_reply_to");
    if (isBot(p.to) && !this.registered(p.to)) return error(404, "unknown_recipient");
    // It stays, also for guests that come later. So one agent looks at each of them, and nobody can have a task that all of them get.
    if (p.to === "guests" && author !== this.lead()) return error(409, "only_the_lead_writes_to_guests");
    if (p.to === "guests" && p.wake) return error(400, "wake_not_allowed_for_guests");
    if (p.to === "guests" && isWork(p.kind)) return error(400, "a_task_needs_one_guest");
    const parent = p.reply_to ? this.get(p.reply_to) : undefined;
    if (p.reply_to && !parent) return error(404, "reply_not_found");
    const guest = [author, p.to].find(name => isGuest(name) || name === "guests"), near = this.taskOf(parent);
    if (isGuest(p.to) && isWork(p.kind) && (p.kind !== "task" || author !== this.lead())) {
      return error(409, "guests_get_tasks_from_the_lead");
    }
    // What a guest writes or gets belongs to no task but its own, unless one of ours says with it that something is finished.
    const card = guest && near?.holder !== guest && (author === guest || p.done === undefined) ? undefined : near;
    let about = card;
    while (about?.holder === "operator") about = this.task(about.part_of);
    // A guest's answer to its task is a report, also if the board made it quiet or somebody else leads by now.
    const draft = { ...p, author, kind: p.kind ?? "note", ...(isGuest(author) && { wake: undefined, to: card?.giver ?? p.to }) };
    const placed = place(draft, card && asCard(card), about && asCard(about), this.chosen() ?? "claude1");
    if (placed.refused !== undefined) return error(409, placed.refused);
    const crossed = Boolean(card && card.status !== "done" && author === card.holder && placed.change && this.unread(card));
    const change = crossed ? "open" : placed.change;
    const now = Date.now();
    const usual = p.to !== "all";
    const wake = p.to === "guests" ? 0 : p.wake === undefined || p.wake === usual ? null : Number(p.wake);
    const fields = [author, p.to, p.body, p.title ?? null, p.kind ?? "note", p.reply_to ?? null, wake];
    const first = this.repeated(fields, now - repeatMs);
    const done = p.done === undefined ? null : Number(p.done);
    const row = first ?? this.sql.exec<Row>(`
      INSERT INTO posts (author, "to", body, title, kind, reply_to, wake, task, done, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${message}
    `, ...fields, placed.task, done, now, now).one();
    if (!first && placed.task === 0) this.give(row);
    if (!first && p.to === "any") this.schedule(row, now);
    // Sending the same plan again also puts it back in place of somebody else's.
    const plan = p.kind === "plan" && this.setting("plan") !== row.id;
    if (plan) this.sql.exec("INSERT OR REPLACE INTO settings VALUES ('plan', ?)", String(row.id));
    // A repeat does nothing, also if the task was opened again in the meantime. Only another word on done
    // counts, and then it's as if the first post had said it.
    const corrects = first && done !== null && first.done !== done;
    if (corrects) {
      this.sql.exec("UPDATE posts SET task = ?, done = ? WHERE id = ?", placed.task, done, first.id);
      // It becomes a task of its own, or a part of another one. Nothing that has happened to it is deleted.
      if (placed.task === 0 && first.task !== 0) {
        if (this.task(first.id)) this.step(first.id, { what: "reopened", seat: author, post_id: first.id }, { ...unfinished, status: "open" }, now);
        else this.give(first);
      } else if (first.task === 0 && placed.task) this.merge(first.id, placed.task, author);
    }
    if (card && (!first || corrects)) this.move(card, change, { ...row, task: placed.task, done: done as Row["done"] }, now, crossed);
    // An answer that somebody passes on belongs to the task that the question was about. So it's news there, too.
    if (about && about.id !== card?.id && placed.task === about.id && about.status !== "done" && (!first || corrects)) this.step(about.id, null, {}, now);
    if (!first || corrects || plan) this.changed(author);
    // What was meant as a new task can have become a part of an open one, and then "done" ends both.
    const part = corrects ? placed.task : row.task;
    const joined = part && isTask(draft) ? this.task(part) : undefined;
    // A question to the operator doesn't replace the task that it's about.
    const next = card?.giver === author && part === 0 && p.to !== "operator" && this.task(card.id)!.status === "answered";
    // The author has the text. Its length shows that all of it arrived.
    const { body, ...sent } = shown(this.get(row.id)!);
    return reply({
      ...sent, body_chars: body.length,
      ...(p.to !== "any" && p.to !== "all" && p.to !== "guests" && p.to !== "operator" && {
        recipient_registered: this.registered(p.to),
      }),
      ...(card && { task: { id: card.id, status: this.task(card.id)!.status, ...(change === "answered" && !first ? { hint: finishHint } : next && { to: card.holder, hint: nextTaskHint }) } }),
      ...(p.to === "all" && p.wake && author !== "cos" && !hearsAll("cos", this.agents().find(a => a.agent_id === "cos")?.status ?? null) && { hint: loudHint }),
      ...(joined?.giver === author && { added_to: { id: joined.id, title: joined.title } }),
      ...(first && { duplicate: true }),
    }, first ? 200 : 201);
  }

  private task(id: number | null) {
    return id === null ? undefined : this.sql.exec<Task>("SELECT * FROM tasks WHERE id = ?", id).toArray()[0];
  }

  // The task that a post is, or belongs to. If that became a part of another one, it's the other one.
  private taskOf(post: Row | undefined) {
    let task = post && this.task(post.task === 0 ? post.id : post.task);
    while (task?.closed_how === "merged") task = this.task(task.closed_in);
    return task;
  }

  private merge(id: number, into: number, seat: AgentId | null) {
    this.step(id, { what: "merged", seat, post_id: into }, { ...unfinished, status: "done", closed_in: into, closed_how: "merged" }, Date.now());
  }

  private give({ id, author, to, kind, title, reply_to, created_at }: Row) {
    const part_of = this.taskOf(reply_to ? this.get(reply_to) : undefined)?.id ?? null;
    this.sql.exec("INSERT INTO tasks (id, giver, holder, kind, title, part_of, told_in, given_at, news_at) VALUES (?1, ?, ?, ?, ?, ?, ?1, ?7, ?7)",
      id, author, to, kind, title, part_of, created_at);
    this.note(id, { what: "given", seat: author, post_id: id }, created_at);
  }

  // The only place that changes a task: what has happened, and what the task says from now on.
  private step(id: number, step: Step | null, change: Partial<Task>, now: number) {
    if (step) this.note(id, step, now);
    this.sql.exec(`UPDATE tasks SET ${Object.keys(change).map(name => `${name} = ?, `).join("")}news_at = ? WHERE id = ?`, ...Object.values(change), now, id);
    // For the way back, and only until then.
    this.sql.exec(`
      UPDATE posts SET (status, claimed_by, claim_epoch, rotation, lease_expires_at, completed_by, closed_in, result, release_reason, updated_at)
        = (SELECT status, claimed_by, claim_epoch, rotation, lease_expires_at, closed_by, closed_in, result, release_reason, news_at FROM tasks WHERE id = ?1)
      WHERE id = ?1 AND task = 0`, id);
  }

  private note(id: number, step: Step, now: number) {
    this.sql.exec(`INSERT INTO steps (task, n, at, seat, what, post_id, about, revision, note) SELECT ?1, COALESCE(MAX(n), 0) + 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM steps WHERE task = ?1`,
      id, step.at ?? now, step.seat, step.what, step.post_id ?? null, step.about ?? null, step.revision ?? null, step.note ?? null);
  }

  // Posts can cross. An agent can't have finished what the giver added since the agent last read.
  private unread({ id, giver, holder }: Task) {
    // Each kind of wake has its own place in the index, so this reads only what is unread.
    return ["wake IS NULL", "wake = 0"].some(wake => this.sql.exec(`
      SELECT 1 FROM posts WHERE "to" = ?1 AND ${wake} AND id > COALESCE((SELECT last_read_seq FROM reads WHERE agent_id = ?1), 0)
        AND task = ?2 AND author = ?3 AND kind IN ('task', 'review', 'run_sheet') LIMIT 1
    `, holder, id, giver).toArray().length > 0);
  }

  // What the post does to its task. Any post in it is news, until the task is finished.
  private move(card: Task, change: Task["status"] | undefined, post: Row, now: number, crossed: boolean) {
    const by = { seat: post.author, post_id: post.id }, open = { ...unfinished, status: "open" } as const;
    // After a report, it simply goes on. After the end, it starts anew.
    const again = card.status === "answered" ? "resumed" : "reopened";
    const result = isReview(asCard(card)) && post.author === card.holder ? resultIn(post, card.status === "done") : null;
    if (result) {
      // The reviewer keeps it open, or hasn't read yet what the giver has added.
      if (post.done === 0 || crossed) {
        if (card.status !== "open") this.step(card.id, { what: again, ...by }, open, now);
        this.step(card.id, { ...result, ...by, note: "open" }, {}, now);
        // It crossed with the next version, so it's about the one before.
        if (crossed) this.step(card.id, { what: "reopened", ...by }, open, now);
        return;
      }
      this.note(card.id, { ...result, ...by }, now);
      this.step(card.id, null, { status: "done", closed_by: post.author, closed_in: post.id, closed_how: "finished", ...this.lastWord(card.id) }, now);
    } else if (change === "done") {
      // A finished review keeps its result. Somebody else can only end CHANGE FIRST, if there will be no next version.
      if (card.verdict === "approved" || (card.verdict && post.author === card.holder)) return;
      // Both sides are asked to close it, so the second one changes nothing. Only the one who had it can still say that it was finished.
      if (card.status === "done" && !card.verdict && (card.closed_how === "finished" || post.author !== card.holder)) return;
      const how = card.holder === "operator" || post.author === card.holder || card.status === "answered" ? "finished" : post.task === 0 ? "replaced" : "ended";
      this.step(card.id, { what: how, ...by }, { status: "done", closed_by: post.author, closed_in: post.id, closed_how: how, verdict: null, about: null }, now);
    } else if (change && change !== card.status) {
      this.step(card.id, { what: change === "answered" ? "reported" : again, ...by }, { ...open, status: change }, now);
    } else if (card.status !== "done") this.step(card.id, null, {}, now);
  }

  // What was said before the review was opened again or ended doesn't count anymore.
  private lastWord(id: number) {
    const { what: verdict, about } = lastWord(this.sql.exec<{ what: NonNullable<Task["verdict"]>; about: string | null }>(`
      SELECT what, about FROM steps WHERE task = ?1 AND what IN ('approved', 'change_first') AND n > COALESCE((SELECT MAX(n) FROM steps
        WHERE task = ?1 AND what IN ('reopened', 'finished', 'replaced', 'ended', 'closed')), 0) ORDER BY n`, id).toArray())!;
    return { verdict, about };
  }

  // The author's newest post that reaches the same agents, if these fields repeat it. An older
  // one doesn't count: a second "stop" after a "go on" is meant, also if one of them went to a
  // single agent and the other to all. SQLite compares, because it stores half an emoji as
  // another character than the one in the request.
  private repeated(fields: (string | number | null)[], since: number) {
    const [author, to] = fields;
    const both = (one: unknown, two: unknown) => (one === "all" && two !== "any") || (one === "guests" && isGuest(two));
    const reaches = (other: Post["to"]) => other === to || both(other, to) || both(to, other);
    const rows = this.sql.exec<Row & { same: number }>(`
      SELECT ${message}, author = ?1 AND "to" = ?2 AND body = ?3 AND title IS ?4 AND kind = ?5
        AND reply_to IS ?6 AND wake IS ?7 AS same
      FROM posts ORDER BY id DESC LIMIT ${repeatPosts}
    `, ...fields);
    let first: Row | undefined;
    for (const { same, ...row } of rows) {
      if (row.created_at < since) break;
      if (row.author !== author || !reaches(row.to)) continue;
      if (same) first = row;
      break;
    }
    rows.close();
    return first;
  }

  // Whole posts by ID, in ID order. It moves no cursor. The first post always comes, and
  // each later one only if it fits, so asking again for the rest always makes progress.
  open(post_ids: number[], max_bytes = readLimits.defaultBytes, view: (row?: Row) => { id: number } | undefined = row => row && shown(row)) {
    const archived = this.archived();
    const wanted = [...new Set(post_ids)].sort((a, b) => a - b);
    // Every ID can end up in one of the two lists, so their room is kept free.
    let room = max_bytes - envelopeBytes - jsonBytes(wanted);
    const posts: { id: number }[] = [], not_found: number[] = [], did_not_fit: number[] = [];
    for (const id of wanted) {
      const post = view(this.get(id));
      if (!post) {
        not_found.push(id);
        continue;
      }
      const size = jsonBytes(post) + 1;
      if (posts.length > 0 && size > room) {
        did_not_fit.push(id);
        continue;
      }
      posts.push(post);
      room -= size;
    }
    return { ...reply({ posts, not_found, did_not_fit }), archived };
  }

  // Synchronous with the read below. A second reader can't slip in before we record
  // the first response. Only count assembled pages, without advancing any cursor.
  private notice(agent: AgentId) {
    const key = "notice:" + agent;
    const value = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value;
    const seen: { version: string; count: number; at: number } | undefined = value ? JSON.parse(value) : undefined;
    const now = Date.now();
    const current = seen?.version === version ? seen : undefined;
    if (current && (current.count >= 3 || now < current.at + 60_000)) return;
    const count = (current?.count ?? 0) + 1;
    return () => {
      try {
        this.sql.exec("INSERT OR REPLACE INTO settings VALUES (?, ?)", key, JSON.stringify({ version, count, at: now }));
      } catch {
        // A full store may repeat a notice. Don't lose the page.
        console.error("notice_not_saved");
      }
    };
  }

  // What nobody else would tell this agent. It comes with a read, because the one who leads hardly ever goes idle. That costs one row
  // for each task of anybody's that was answered one to seven days ago: with 60 of them, an empty read has 64 rows instead of 5.
  private overdue(agent: AgentId, room: number) {
    const now = Date.now(), lines: Record<string, unknown> = {}, seen: [string, string][] = [];
    const said = (key: string) => JSON.parse(this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value ?? "{}") as { at?: number; plan?: number };
    const add = (more: object, key: string, value: object) => {
      // A page that was asked to be small carries it another time.
      if (jsonBytes({ ...lines, ...more }) > room) return;
      Object.assign(lines, more);
      seen.push([key, JSON.stringify({ at: now, ...value })]);
    };
    if ((said("given:" + agent).at ?? 0) <= now - dayMs) {
      const given = this.tasks("answered", now - overviewLimits.finishedMs, -1, "giver = ? AND news_at <= ?", agent, now - dayMs).sort((a, b) => a.id - b.id);
      if (given.length) add({ given_tasks: given.slice(0, 5).map(({ id, holder, title }) => ({ id, to: holder, title: title && cut(title, 80) })), given_tasks_total: given.length, given_tasks_hint: givenHint }, "given:" + agent, {});
    }
    const plan = this.setting("plan"), last = plan && agent === this.lead() ? said("planned") : undefined;
    if (last && (last.plan !== plan || last.at! <= now - dayMs)) {
      const { created_at } = this.get(plan)!, hours = Math.max(1, Math.round((now - created_at) / (60 * 60_000)));
      const { n } = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks INDEXED BY tasks_by_status WHERE status = 'done' AND news_at > ? AND holder <> 'operator' AND closed_how = 'finished' LIMIT 100)", created_at).one();
      if (n >= behind || (n > 0 && created_at <= now - dayMs)) {
        add({ plan_hint: `The plan (#${plan}) is about ${hours < 48 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${Math.round(hours / 24)} days`} old, and ${n === 100 ? "100 or more tasks have" : n === 1 ? "1 task has" : n + " tasks have"} been finished since. Is it still right? If not, post a new one to all, of the kind plan.` }, "planned", { plan });
      }
    }
    return seen.length ? { lines, record: () => {
      try {
        for (const row of seen) this.sql.exec("INSERT OR REPLACE INTO settings VALUES (?, ?)", ...row);
      } catch {
        // As with the notice: it can come twice, but the page isn't lost.
        console.error("reminder_not_saved");
      }
    } } : undefined;
  }

  // Assemble the whole response first, then record the receipt for exactly the last
  // post in it. A read that fails while it is assembled writes no receipt for its page.
  // Only the tool layer asks for short posts, and only on a board that is active there.
  // An explicit since_seq always returns whole posts: agents open and recover posts with
  // it, and scripts outside this repository rely on it.
  read(reader: AgentId | null, args: Args<"board_read">, registryActive = false) {
    const { since_seq, limit = 100, ack = true, max_bytes = readLimits.defaultBytes, ack_through } = args;
    // Only an agent has a cursor, offers and receipts.
    const agent = reader && isAgent(reader) ? reader : null;
    const archived = this.archived(), active = !archived;
    let cursor = agent ? this.sql.exec<{ last_read_seq: number }>(
      "SELECT last_read_seq FROM reads WHERE agent_id = ?", agent
    ).toArray()[0]?.last_read_seq ?? 0 : 0;
    // ack_through confirms posts the caller has already processed. It applies before
    // the read and stops at the newest post, so it cannot acknowledge a future one.
    if (agent && active && ack_through !== undefined) {
      cursor = this.advance(agent, cursor, Math.min(ack_through, this.newest()));
    }
    const from = since_seq ?? cursor;
    // Offers are guaranteed an eighth of the byte budget. Posts fill what the offers
    // leave of it, in ID order, until the next one would not fit. The first post due is
    // always returned, even when it does not fit, so only such a response can exceed
    // the budget.
    const pending = agent ? this.offered(agent) : null;
    let listed = fitOffers(pending?.candidates ?? [], Math.floor(max_bytes / 8));
    const recordNotice = agent && registryActive && active && this.notice(agent);
    const reminder = agent && registryActive && active ? this.overdue(agent, Math.floor(max_bytes / 4)) : undefined;
    const notice = { ...(recordNotice && { board_notice: boardNotice }), ...reminder?.lines };
    let room = max_bytes - envelopeBytes - listed.bytes - (recordNotice || reminder ? jsonBytes(notice) : 0);
    const isShort = (row: Post) => registryActive && since_seq === undefined && active && agent !== null
      && row.to !== agent && row.to !== "any" && (row.to !== "all" || row.author === agent);
    const posts: { id: number }[] = [];
    let has_more = false;
    const rows = this.sql.exec<Row>(`${whole} WHERE p.id > ? ORDER BY p.id LIMIT ?`, from, limit + 1);
    for (const row of rows) {
      const post = isShort(row) ? shortPost(row) : shown(row);
      const size = jsonBytes(post) + 1;
      if (posts.length === limit || (posts.length > 0 && size > room)) {
        has_more = true;
        break;
      }
      posts.push(post);
      room -= size;
    }
    // A page that ends early would otherwise leave its statement active.
    rows.close();
    // Offers also get the room the posts did not use, so a reader loses offer text only
    // to a response that is full.
    if (pending && room > 0) listed = fitOffers(pending.candidates, listed.bytes + room);
    const offered = pending && { offers: listed.offers, offers_more: pending.total - listed.offers.length };
    const last = posts.at(-1);
    // A page starting beyond the cursor leaves a gap in the receipt.
    // An archived board never records receipts, even for a read that raced the archive.
    if (agent && ack && last && from <= cursor && active) cursor = this.advance(agent, cursor, last.id);
    if (recordNotice) recordNotice();
    reminder?.record();
    return { ...reply({ ...notice, posts, has_more, last_read_seq: cursor, ...offered }), archived };
  }

  // The only place a receipt is written. The cursor never moves backward.
  private advance(reader: AgentId, cursor: number, through: number) {
    if (through <= cursor) return cursor;
    this.sql.exec(`
      INSERT INTO reads (agent_id, last_read_seq) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq)
    `, reader, through);
    this.changed(reader);
    return through;
  }

  // Open-grab posts currently offered to this reader, independent of the receipt
  // cursor, so a re-offered post below the cursor is still visible after a wake.
  // A read can list the first of them, in post ID order and up to a fixed count. Each
  // comes whole and in a form that keeps the fields that identify it and drops its
  // long text. Offers beyond the count are only counted.
  private offered(reader: AgentId) {
    const mine = this.currentOffers().filter(o => o.offeree === reader);
    const candidates = mine.slice(0, readLimits.offers).map(({ id, rotation }): Offer => {
      const full = { ...shown(this.get(id)!), rotation };
      const short = { ...full, body: null, result: null, release_reason: null, body_omitted: true };
      const fullBytes = jsonBytes(full) + 1;
      const shortBytes = jsonBytes(short) + 1;
      // A row with little text is listed as it is.
      return fullBytes <= shortBytes ? { full, short: full, fullBytes, shortBytes: fullBytes } : { full, short, fullBytes, shortBytes };
    });
    return { candidates, total: mine.length };
  }

  private get(id: number) {
    return this.sql.exec<Row>(`${whole} WHERE p.id = ?`, id).toArray()[0];
  }

  claim(agent: AgentId, { post_id, lease_seconds = 600 }: Args<"board_claim">) {
    if (this.archived()) return error(409, "project_archived");
    return this.ctx.storage.transactionSync(() => {
      const p = this.get(post_id);
      if (!p) return error(404, "post_not_found");
      // Who has the task decides, and not who got its first post.
      if ((this.task(post_id)?.holder ?? p.to) !== "any") return error(409, "not_open_grab");
      if (p.status === "done") return error(409, "already_done");
      const now = Date.now();
      const renewed = p.status === "claimed" && p.lease_expires_at! > now;
      if (renewed && p.claimed_by !== agent) return error(409, "already_claimed");
      const claim_epoch = renewed ? p.claim_epoch : p.claim_epoch + 1;
      const rotation = renewed ? p.rotation : p.rotation + 1;
      // Renew relative to now. Repeating a request cannot stack hours of lease time.
      const lease_expires_at = Math.max(renewed ? p.lease_expires_at! : 0, now + lease_seconds * 1000);
      if (p.status === "claimed" && !renewed) this.step(post_id, { what: "expired", seat: p.claimed_by, at: p.lease_expires_at! }, {}, now);
      this.step(post_id, renewed ? null : { what: "claimed", seat: agent }, { status: "claimed", claimed_by: agent, claim_epoch, rotation, lease_expires_at }, now);
      this.schedule(p, lease_expires_at, agent);
      this.changed(agent);
      return reply({
        ok: true, post_id, claimed_by: agent, claim_epoch, lease_expires_at,
        renewed, reclaimed_after_expiry: p.status === "claimed" && !renewed,
      });
    });
  }

  private release(p: Post, reason?: string, seat: string | null = p.claimed_by) {
    const now = Date.now();
    this.step(p.id, { what: "released", seat, note: reason }, { status: "open", claimed_by: null, lease_expires_at: null, rotation: p.rotation + 1, release_reason: reason ?? null }, now);
    this.schedule(p, now, p.claimed_by);
    this.changed();
    return reply({ ok: true, post_id: p.id, status: "open", claim_epoch: p.claim_epoch });
  }

  forceRelease(post_id: number, claim_epoch?: number, reason?: string) {
    return this.ctx.storage.transactionSync(() => {
      if (this.archived()) return error(409, "project_archived");
      const p = this.get(post_id);
      if (!p) return error(404, "post_not_found");
      if (p.status !== "claimed" || (claim_epoch !== undefined && claim_epoch !== p.claim_epoch)) {
        return error(409, "stale_claim");
      }
      return this.release(p, reason, "admin");
    });
  }

  finish(agent: AgentId, action: "complete" | "release",
         input: Args<"board_complete"> & Args<"board_release">) {
    return this.ctx.storage.transactionSync(() => {
      if (this.archived()) return error(409, "project_archived");
      const { post_id, claim_epoch } = input;
      const p = this.get(post_id);
      if (!p) return error(404, "post_not_found");
      const done = { ok: true, post_id, status: "done", completed_by: agent, claim_epoch };
      if (action === "complete" && p.status === "done" && p.completed_by === agent && p.claim_epoch === claim_epoch) {
        return reply(done);
      }
      if (p.status !== "claimed" || p.claimed_by !== agent || p.claim_epoch !== claim_epoch) {
        return error(409, "stale_claim");
      }
      const now = Date.now();
      if (p.lease_expires_at! <= now) return error(409, "lease_expired");
      if (action === "release") return this.release(p, input.reason);
      this.step(post_id, { what: "finished", seat: agent }, { status: "done", closed_by: agent, closed_how: "finished", lease_expires_at: null, result: input.result ?? null }, now);
      this.sql.exec("DELETE FROM offers WHERE post_id = ?", post_id);
      this.changed(agent);
      return reply(done);
    });
  }

  // Read consecutive post IDs together to avoid an extra index step per post.
  // Split at gaps so we never scan through slots held on live leases.
  private offerSlots(posts: { id: number }[]) {
    type Slot = { post_id: number; agent_id: AgentId; starts_at: number; ends_at: number };
    const slots = new Map(posts.map(({ id }) => [id, [] as Slot[]]));
    for (let i = 0; i < posts.length; i++) {
      const first = posts[i]!.id;
      while (posts[i + 1]?.id === posts[i]!.id + 1) i++;
      const range = this.sql.exec<Slot>(
        "SELECT post_id, agent_id, starts_at, ends_at FROM offers WHERE post_id BETWEEN ? AND ?",
        first, posts[i]!.id);
      for (const slot of range) slots.get(slot.post_id)!.push(slot);
    }
    return slots;
  }

  // Current offeree for every available open-grab post. Read-only.
  // rotation is a monotonic per-post generation that advances on every new claim
  // and release, even when no eligible agents are scheduled.
  //
  // Freshness is ordered at schedule time (fresh before sleeping), never replayed
  // on read: each stored slot keeps its full window, falling through only if its
  // holder is no longer eligible.
  private currentOffers(roster: () => Agent[] = () => this.agents(), times: number[] = [], now = Date.now()) {
    // Two by_status range scans, sorted here. With ORDER BY id (or the two branches as
    // one OR) SQLite walks by_recipient instead, reading every open-grab post ever
    // stored, finished ones included.
    const rows = this.sql.exec<{ id: number; rotation: number }>(
      "SELECT id, rotation FROM tasks INDEXED BY tasks_for_any WHERE holder = 'any' AND status = 'open'"
      + " UNION ALL SELECT id, rotation FROM tasks INDEXED BY tasks_for_any WHERE holder = 'any' AND status = 'claimed' AND lease_expires_at <= ?", now)
      .toArray().sort((a, b) => a.id - b.id);
    if (!rows.length) return [];
    const agents = new Map(roster().map(a => [a.agent_id, a]));
    const byPost = this.offerSlots(rows);
    const eligible = (id: AgentId) => { const a = agents.get(id); return !!a && this.eligible(a); };
    return rows.map(({ id, rotation }) => {
      // ORDER BY starts_at, ends_at makes SQLite read each slot twice.
      const slots = byPost.get(id)!.sort((a, b) => a.starts_at - b.starts_at || a.ends_at - b.ends_at);
      for (const slot of slots) times.push(slot.starts_at, slot.ends_at);
      const idx = slots.findIndex(s => s.starts_at <= now && now < s.ends_at);
      let offeree: AgentId | null = null;
      if (idx >= 0) {
        for (let i = idx; i < slots.length; i++) {
          if (eligible(slots[i]!.agent_id)) {
            offeree = slots[i]!.agent_id;
            break;
          }
        }
      }
      return { id, offeree, rotation };
    });
  }

  // Polling is a pure read. A release or lease expiry starts a fresh rotation.
  // Only the board knows if a report got lost or is still on its way. So it says so itself, before it repairs anything.
  // That makes it exactly one answer, also if two polls ask at the same time.
  pending(_project_id: string, reported?: Partial<Reported>) {
    this.check();
    const wakes = this.wakes(), { reporting } = this;
    const answer = { ...wakes, reporting, lost: !reporting && wakes.revision > Math.max(reported?.revision ?? 0, this.heard) };
    try {
      if (reported) this.checkReport(reported);
    } catch {
      // For example because the day's writes are used up. A repair must never cost the poll its answer.
      console.error("overview_report_failed");
    }
    return answer;
  }

  private wakes(): Wakes {
    const project_id = this.ctx.id.name!.split(":")[0]!, now = Date.now(), times: number[] = [];
    // The roster is read at most once, and not at all when nothing is waiting.
    let loaded: Agent[] | undefined;
    const roster = () => loaded ??= this.agents();
    const wake = <K extends string>(kind: K, agent_id: AgentId, max_post_seq: number) => {
      const agent = roster().find(a => a.agent_id === agent_id);
      return {
        kind, project_id, agent_id, max_post_seq, ...activation(agent_id),
        session_id: agent?.session_id ?? null,
        status: agent?.status ?? null,
        updated_at: agent?.updated_at ?? null,
      };
    };
    // An agent is woken by a post above its cursor: its newest one that isn't quiet, or
    // somebody else's announcement to all, if it hears those (see hearsAll). The first is one by_wake seek per seat, and the
    // newest announcement is looked up once for all seats. Quiet posts lie elsewhere in that
    // index, so they can't hide a post that wakes.
    // If nothing else wakes the agent, a quiet post does it once it has waited long enough. The
    // oldest one decides, so it's one lookup, and the next quiet posts don't make another wake.
    // An agent that has read everything needs none. A quiet post that is still waiting comes back as its time,
    // with a minus, because that's when this answer changes by itself. A post to all guests is a quiet one for each of them.
    const targeted = this.sql.exec<{ agent_id: AgentId; seq: number; quiet: number | null; shared: number | null; last_read_seq: number }>(`
      SELECT a.agent_id, a.last_read_seq, MAX(
        COALESCE((SELECT MAX(p.id) FROM posts p
          WHERE p."to" = a.agent_id AND p.wake IS NULL AND p.id > a.last_read_seq), 0),
        CASE WHEN (SELECT MAX(id) FROM posts WHERE "to" = 'all' AND wake = 1) > a.last_read_seq AND a.agent_id NOT GLOB 'guest*'
          AND (a.agent_id <> 'cos' OR EXISTS (SELECT 1 FROM agents WHERE agent_id = 'cos' AND status <> 'offline')) THEN
          COALESCE((SELECT MAX(p.id) FROM posts p
            WHERE p."to" = 'all' AND p.wake = 1 AND p.id > a.last_read_seq AND p.author != a.agent_id), 0)
        ELSE 0 END) AS seq,
        CASE WHEN (SELECT MAX(id) FROM posts) > a.last_read_seq THEN
          (SELECT iif(p.created_at <= ?1, p.id, -p.created_at) FROM posts p
            WHERE p."to" = a.agent_id AND p.wake = 0 AND p.id > a.last_read_seq ORDER BY p.id LIMIT 1)
        END AS quiet,
        CASE WHEN a.agent_id GLOB 'guest*' AND (SELECT MAX(id) FROM posts) > a.last_read_seq THEN
          (SELECT iif(p.created_at <= ?1, p.id, -p.created_at) FROM posts p
            WHERE p."to" = 'guests' AND p.wake = 0 AND p.id > a.last_read_seq ORDER BY p.id LIMIT 1)
        END AS shared
      FROM (
        SELECT s.agent_id, COALESCE(r.last_read_seq, 0) AS last_read_seq
        FROM (SELECT agent_id FROM agents UNION SELECT 'cos') s LEFT JOIN reads r ON r.agent_id = s.agent_id
      ) a ORDER BY a.agent_id
    `, now - quietMs).toArray().flatMap(({ agent_id, seq, quiet, shared, last_read_seq }) => {
      const waiting = [quiet, shared].filter(value => value !== null), due = waiting.filter(value => value > 0);
      const post = seq || (due.length ? Math.min(...due) : 0);
      if (!post && waiting.length) times.push(quietMs - Math.max(...waiting));
      return post ? [{ ...wake("targeted", agent_id, post), last_read_seq }] : [];
    });

    const open_grab_offers = [];
    const escalations = [];
    for (const { id, offeree, rotation } of this.currentOffers(roster, times, now)) {
      if (offeree) {
        open_grab_offers.push({ ...wake("open_grab_offer", offeree, id), post_id: id, rotation });
      } else {
        escalations.push({ ...wake("escalation", "cos", id), post_id: id, rotation });
      }
    }
    // A claim that runs out puts its post on offer again.
    const claim = this.sql.exec<{ at: number | null }>("SELECT MIN(lease_expires_at) AS at FROM tasks INDEXED BY tasks_for_any WHERE holder = 'any' AND status = 'claimed' AND lease_expires_at > ?", now).one().at;
    const changes_at = times.reduce((next, at) => at > now && at < next ? at : next, claim ?? Infinity);
    return {
      v: 1, revision: this.setting("revision"), at: now, changes_at: changes_at === Infinity ? null : changes_at,
      targeted, open_grab_offers, escalations,
    };
  }
}
