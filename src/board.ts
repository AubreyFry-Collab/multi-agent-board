import { DurableObject } from "cloudflare:workers";
import { isAgent, type AgentId } from "./auth";
import { error, inTime, overviewLimits, readLimits, reply, type Args, type Env, type Overview, type Wakes } from "./contract";
import type { Reported } from "./registry";
import { boardNotice, version } from "./releases";
import { validSession } from "./sessions.mjs";
import { place, verdictOf, type Card } from "./tasks";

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
// The other three are about tasks, see tasks.ts: which task the post belongs to, what it said with done,
// and which post closed this task.
type Row = Post & { wake: 0 | 1 | null; task: number | null; done: 0 | 1 | null; closed_in: number | null };

// What the board shows of a stored post. A post that follows the rule looks as it always did.
function shown({ wake, task, done, closed_in, ...post }: Row) {
  return wake === null ? post : { ...post, wake: wake === 1 };
}

// The same post sent again within this time is a repeat, such as after a lost answer. The
// search for it ends after the board's newest posts, so an agent that posts in a loop can't
// make each post cost more than the one before.
const repeatMs = 5 * 60_000;
const repeatPosts = 50;

// Quiet means "not right now", never "maybe never": after this time, an unread quiet post wakes its agent.
const quietMs = 15 * 60_000;

// The board reports to its zone at least this often, even if it knows of no change. That also covers what
// an older Worker changed in the meantime, because that one doesn't count its changes.
const reportMs = 60 * 60_000;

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
  return { harness: agent_id, account: null };
}

function sameSessionId(harness: string, a: string, b: string) {
  return harness === "codex" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export class ProjectBoard extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly windowMs: number;
  private readonly staleMs: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const seconds = Number(env.OFFER_WINDOW_SECONDS);
    this.windowMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 90) * 1000;
    const stale = Number(env.AGENT_STALE_SECONDS);
    this.staleMs = (Number.isFinite(stale) && stale > 0 ? stale : 1800) * 1000;
    this.ensureSchema();
  }

  private ensureSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY, harness TEXT NOT NULL, account TEXT,
        session_id TEXT, status TEXT NOT NULL, capabilities TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reads (
        agent_id TEXT PRIMARY KEY, last_read_seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        author TEXT NOT NULL, "to" TEXT NOT NULL, body TEXT NOT NULL,
        title TEXT, kind TEXT NOT NULL, reply_to INTEGER REFERENCES posts(id),
        status TEXT NOT NULL DEFAULT 'open', claimed_by TEXT,
        claim_epoch INTEGER NOT NULL DEFAULT 0, rotation INTEGER NOT NULL DEFAULT 1, lease_expires_at INTEGER,
        completed_by TEXT, result TEXT, release_reason TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_recipient ON posts ("to", id);
      CREATE INDEX IF NOT EXISTS by_status ON posts ("to", status, lease_expires_at);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS offers (
        post_id INTEGER NOT NULL REFERENCES posts(id), agent_id TEXT NOT NULL,
        starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
        PRIMARY KEY (post_id, agent_id)
      );
    `);
    // Idempotent upgrade for boards created before the rotation column existed.
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(posts)").toArray();
    if (!columns.some(column => column.name === "rotation")) {
      this.sql.exec("ALTER TABLE posts ADD COLUMN rotation INTEGER NOT NULL DEFAULT 1");
    }
    // The same for wake, which a Worker without it leaves empty. That Worker looks up
    // waiting posts through by_recipient, so that index stays for the way back.
    if (!columns.some(column => column.name === "wake")) this.sql.exec("ALTER TABLE posts ADD COLUMN wake INTEGER");
    this.sql.exec('CREATE INDEX IF NOT EXISTS by_wake ON posts ("to", wake, id)');
    // Old posts keep NULL, so they never become tasks. An older Worker leaves all of these empty.
    if (!columns.some(column => column.name === "task")) {
      this.sql.exec(`
        ALTER TABLE posts ADD COLUMN task INTEGER;
        ALTER TABLE posts ADD COLUMN done INTEGER;
        ALTER TABLE posts ADD COLUMN closed_in INTEGER;
        ALTER TABLE agents ADD COLUMN status_since INTEGER;
        ALTER TABLE agents ADD COLUMN acted_at INTEGER;
      `);
    }
    // Only tasks are in it, so it stays small however many posts there are.
    this.sql.exec("CREATE INDEX IF NOT EXISTS by_task ON posts (status, updated_at) WHERE task = 0");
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
  private checkReport({ revision = 0, newest = 0, reported_at = 0 }: Partial<Reported>) {
    if (this.reporting) return;
    if (this.setting("revision") > revision) this.ctx.waitUntil(this.report(false));
    // The hourly report is a change of its own, so that the registry takes it.
    else if (this.newest() > newest || reported_at < Date.now() - reportMs) this.changed();
  }

  private tasks(status: Post["status"], since: number, limit: number, which = "1", ...values: (string | number)[]) {
    // part_of is the task that this one was given for, or that the question is about. closing is the start
    // of the post that finished it.
    return this.sql.exec<Row & { part_of: number | null; closing: string | null }>(`
      SELECT p.id, p.title, p.kind, p.author, p."to", p.status, p.claimed_by, p.lease_expires_at, p.completed_by,
        p.closed_in, p.created_at, p.updated_at, iif(p."to" = 'operator', p.body, '') AS body,
        iif(q.task = 0, q.id, q.task) AS part_of, substr(c.body, 1, 100) AS closing
      FROM posts p INDEXED BY by_task LEFT JOIN posts q ON q.id = p.reply_to LEFT JOIN posts c ON c.id = p.closed_in
      WHERE p.task = 0 AND p.status = ? AND p.updated_at > ? AND (${which}) ORDER BY p.updated_at DESC LIMIT ?
    `, status, since, ...values, limit).toArray();
  }

  // Everything that the zone's overview may show of this board, field by field. No text of a post, except
  // for the question to the operator and the plan, which are written for it.
  private overview(): Overview {
    const { questions, open, finished, finishedMs, counted, question, planLines, planLine } = overviewLimits;
    const roster = this.agents();
    const seen = new Map(this.sql.exec<{ agent_id: string; last_read_seq: number }>("SELECT * FROM reads").toArray()
      .map(({ agent_id, last_read_seq }) => [agent_id, last_read_seq]));
    const recently = Date.now() - finishedMs;
    const newestFirst = (a: Row, b: Row) => b.id - a.id;
    // SQLite counts a negative limit as none. Open tasks are few, and the total has to be right.
    const unfinished = [...this.tasks("open", 0, -1), ...this.tasks("claimed", 0, -1)].sort(newestFirst);
    const asked = unfinished.filter(p => p.to === "operator").reverse();
    const waiting = unfinished.filter(p => p.to !== "operator");
    // The newest ones, however old they are, because nobody has said that they're finished.
    const answered = this.tasks("answered", 0, finished);
    const task = ({ id, title, author, created_at, part_of }: Row & { part_of: number | null }) =>
      ({ id, title, from: author, created_at, part_of });
    const end = ({ updated_at, completed_by, closed_in }: Row) =>
      ({ closed_at: updated_at, closed_by: completed_by, closed_in });
    const plan = this.get(this.setting("plan"));
    const lines = plan?.body.split("\n").map(line => line.trim().replace(/^[-*•]\s+/, "")).filter(Boolean) ?? [];
    return {
      agents: [...roster, ...(roster.some(a => a.agent_id === "cos") ? [] : [{ agent_id: "cos" as const, status: null, status_since: null, updated_at: null, acted_at: null }])]
        .map(({ agent_id, status, status_since, updated_at, acted_at }) =>
          ({ agent_id, status, since: status_since, heartbeat_at: updated_at, acted_at })),
      questions: asked.slice(0, questions).map(p => ({ ...task(p), text: cut(p.body, question) })),
      questions_total: asked.length,
      open: [...waiting.slice(0, open), ...answered].map(p => ({
        ...task(p), kind: p.kind, to: p.to, status: p.status as "open" | "claimed" | "answered",
        started: p.to === "any" ? p.status === "claimed" : (seen.get(p.to) ?? 0) >= p.id,
        claimed_by: p.claimed_by, lease_expires_at: p.lease_expires_at, news_at: p.updated_at,
      })),
      open_total: waiting.length,
      answered_total: answered.length < finished ? answered.length : this.sql.exec<{ n: number }>(`
        SELECT COUNT(*) AS n FROM (SELECT 1 FROM posts INDEXED BY by_task WHERE task = 0 AND status = 'answered' LIMIT ?)
      `, counted).one().n,
      finished: this.tasks("done", recently, finished, `p."to" <> 'operator'`)
        .map(p => ({ ...task(p), kind: p.kind, to: p.to, ...end(p), verdict: verdictOf(p.closing ?? "") })),
      // On their own, so that no number of finished tasks can push out who closed a question.
      questions_closed: this.tasks("done", recently, finished, `p."to" = 'operator'`).map(p => ({ ...task(p), ...end(p) })),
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
      `p."to" = ? OR (p.claimed_by = ? AND p.lease_expires_at > ?) OR (p."to" = 'operator' AND p.author = ?)`, agent, agent, now, agent);
    // What was only answered comes last. Otherwise it would hide what nobody has started.
    const mine = [[...find("open", 0), ...find("claimed", 0)], find("answered", recently)]
      .flatMap(list => list.sort((a, b) => a.id - b.id)).map(({ id, to, title, status }) => ({ id, to, title, status }));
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
      this.sql.exec(`
        DROP TABLE offers;
        CREATE INDEX purge_replies ON posts (reply_to) WHERE reply_to IS NOT NULL;
        DROP TABLE posts;
        DROP TABLE reads;
        DROP TABLE agents;
        DELETE FROM settings;
        INSERT INTO settings VALUES ('archived', '1');
      `);
      this.ensureSchema();
    });
  }

  // "purged" says that nothing is left, because the project is being deleted or already gone. purge() leaves
  // that mark, and archive() leaves the time.
  private archived(): boolean | "purged" {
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

  listAgents() {
    return { ...reply({ agents: this.agents().map(publicAgent) }), archived: this.archived() };
  }

  // An agent that can be offered work: idle, not CoS, with a usable session.
  // Sleeping agents cannot heartbeat, so freshness is a preference, not a requirement.
  private eligible(agent: Agent) {
    return agent.agent_id !== "cos" && agent.status === "idle"
      && validSession(agent.harness, agent.session_id);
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
      this.sql.exec("INSERT INTO offers VALUES (?, ?, ?, ?)", post.id, agent.agent_id, start, start + this.windowMs);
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
          SELECT p.id, MAX(?, COALESCE(p.lease_expires_at, p.updated_at),
                           COALESCE(MAX(o.ends_at), 0)) AS start
          FROM posts p LEFT JOIN offers o ON o.post_id = p.id
          WHERE p."to" = 'any' AND p.status != 'done' AND p.author != ? GROUP BY p.id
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
    if (input.session_id !== undefined && !validSession(previous.harness, input.session_id)) {
      return error(400, "invalid_session_id");
    }
    this.sql.exec(`
      UPDATE agents SET status_since = iif(status = COALESCE(?1, status), status_since, ?3),
        status = COALESCE(?1, status), session_id = COALESCE(?2, session_id), updated_at = ?3 WHERE agent_id = ?4
    `, input.status ?? null, input.session_id ?? null, Date.now(), id);
    const agent = this.agents().find(a => a.agent_id === id)!;
    this.updateAvailability(previous, agent);
    this.changed();
    return reply({ ...publicAgent(agent), ...(input.status === "idle" && this.reminder(id)) });
  }

  post(author: AgentId, p: Args<"board_post">) {
    if (this.archived()) return error(409, "project_archived");
    // A post to any wakes one free agent at a time until one claims it.
    if (p.to === "any" && p.wake !== undefined) return error(400, "wake_not_allowed_for_any");
    if (p.to === "operator" && p.wake) return error(400, "wake_not_allowed_for_operator");
    if (p.to === "operator" && !p.title?.trim()) return error(400, "question_needs_title");
    if (p.kind === "plan" && (p.to !== "all" || p.wake)) return error(400, "plan_is_a_quiet_post_to_all");
    if (p.done !== undefined && !p.reply_to) return error(400, "done_needs_reply_to");
    const parent = p.reply_to ? this.get(p.reply_to) : undefined;
    if (p.reply_to && !parent) return error(404, "reply_not_found");
    const card = this.taskOf(parent);
    let about = card;
    while (about?.to === "operator") about = this.taskOf(about.reply_to ? this.get(about.reply_to) : undefined);
    const placed = place({ ...p, author, kind: p.kind ?? "note" }, card, about);
    if (placed.refused !== undefined) return error(409, placed.refused);
    const change = card && author === card.to && placed.change && this.unread(card) ? "open" : placed.change;
    const now = Date.now();
    const usual = p.to !== "all";
    const wake = p.wake === undefined || p.wake === usual ? null : Number(p.wake);
    const fields = [author, p.to, p.body, p.title ?? null, p.kind ?? "note", p.reply_to ?? null, wake];
    const first = this.repeated(fields, now - repeatMs);
    const done = p.done === undefined ? null : Number(p.done);
    const row = first ?? this.sql.exec<Row>(`
      INSERT INTO posts (author, "to", body, title, kind, reply_to, wake, task, done, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, ...fields, placed.task, done, now, now).one();
    if (!first && p.to === "any") this.schedule(row, now);
    // Sending the same plan again also puts it back in place of somebody else's.
    const plan = p.kind === "plan" && this.setting("plan") !== row.id;
    if (plan) this.sql.exec("INSERT OR REPLACE INTO settings VALUES ('plan', ?)", String(row.id));
    // A repeat does nothing, also if the task was opened again in the meantime. Only another word on done
    // counts, and then it's as if the first post had said it.
    const corrects = first && done !== null && first.done !== done;
    if (corrects) this.sql.exec("UPDATE posts SET task = ?, done = ? WHERE id = ?", placed.task, done, first.id);
    if (card && (!first || corrects)) this.move(card, change, row, now);
    if (!first || corrects || plan) this.changed(author);
    // The author has the text. Its length shows that all of it arrived.
    const { body, ...sent } = shown(row);
    return reply({
      ...sent, body_chars: body.length,
      ...(p.to !== "any" && p.to !== "all" && p.to !== "operator" && {
        recipient_registered: this.sql.exec("SELECT 1 FROM agents WHERE agent_id = ?", p.to).toArray().length > 0,
      }),
      ...(card && { task: { id: card.id, status: this.get(card.id)!.status } }),
      ...(first && { duplicate: true }),
    }, first ? 200 : 201);
  }

  // The task that a post is, or belongs to.
  private taskOf(post: Row | undefined) {
    return post?.task ? this.get(post.task) : post?.task === 0 ? post : undefined;
  }

  // Posts can cross. An agent can't have finished what the giver added since the agent last read.
  private unread({ id, author, to }: Row) {
    return this.sql.exec(`
      SELECT 1 FROM posts WHERE "to" = ?1 AND id > COALESCE((SELECT last_read_seq FROM reads WHERE agent_id = ?1), 0)
        AND task = ?2 AND author = ?3 AND kind IN ('task', 'review', 'run_sheet') LIMIT 1
    `, to, id, author).toArray().length > 0;
  }

  // What the post does to its task. Any post in it is news, until the task is finished.
  private move(card: Row, change: Card["status"] | undefined, { id, author }: Post, now: number) {
    if (change === "done") {
      this.sql.exec("UPDATE posts SET status = 'done', completed_by = ?, closed_in = ?, updated_at = ? WHERE id = ?", author, id, now, card.id);
    } else if (change) {
      this.sql.exec("UPDATE posts SET status = ?, completed_by = NULL, closed_in = NULL, updated_at = ? WHERE id = ?", change, now, card.id);
    } else if (card.status !== "done") {
      this.sql.exec("UPDATE posts SET updated_at = ? WHERE id = ?", now, card.id);
    }
  }

  // The author's newest post that reaches the same agents, if these fields repeat it. An older
  // one doesn't count: a second "stop" after a "go on" is meant, also if one of them went to a
  // single agent and the other to all. SQLite compares, because it stores half an emoji as
  // another character than the one in the request.
  private repeated(fields: (string | number | null)[], since: number) {
    const [author, to] = fields;
    const reaches = (other: Post["to"]) => other === to
      || (other !== "any" && to !== "any" && (other === "all" || to === "all"));
    const rows = this.sql.exec<Row & { same: number }>(`
      SELECT *, author = ?1 AND "to" = ?2 AND body = ?3 AND title IS ?4 AND kind = ?5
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
  open(post_ids: number[], max_bytes = readLimits.defaultBytes) {
    const wanted = [...new Set(post_ids)].sort((a, b) => a - b);
    // Every ID can end up in one of the two lists, so their room is kept free.
    let room = max_bytes - envelopeBytes - jsonBytes(wanted);
    const posts: object[] = [], not_found: number[] = [], did_not_fit: number[] = [];
    for (const id of wanted) {
      const row = this.get(id);
      if (!row) {
        not_found.push(id);
        continue;
      }
      const post = shown(row);
      const size = jsonBytes(post) + 1;
      if (posts.length > 0 && size > room) {
        did_not_fit.push(id);
        continue;
      }
      posts.push(post);
      room -= size;
    }
    return { ...reply({ posts, not_found, did_not_fit }), archived: this.archived() };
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
    const notice = recordNotice ? { board_notice: boardNotice } : {};
    let room = max_bytes - envelopeBytes - listed.bytes - (recordNotice ? jsonBytes(notice) : 0);
    const isShort = (row: Post) => registryActive && since_seq === undefined && active && agent !== null
      && row.to !== agent && row.to !== "any" && (row.to !== "all" || row.author === agent);
    const posts: { id: number }[] = [];
    let has_more = false;
    const rows = this.sql.exec<Row>("SELECT * FROM posts WHERE id > ? ORDER BY id LIMIT ?", from, limit + 1);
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
    return this.sql.exec<Row>("SELECT * FROM posts WHERE id = ?", id).toArray()[0];
  }

  claim(agent: AgentId, { post_id, lease_seconds = 600 }: Args<"board_claim">) {
    if (this.archived()) return error(409, "project_archived");
    return this.ctx.storage.transactionSync(() => {
      const p = this.get(post_id);
      if (!p) return error(404, "post_not_found");
      if (p.to !== "any") return error(409, "not_open_grab");
      if (p.status === "done") return error(409, "already_done");
      const now = Date.now();
      const renewed = p.status === "claimed" && p.lease_expires_at! > now;
      if (renewed && p.claimed_by !== agent) return error(409, "already_claimed");
      const claim_epoch = renewed ? p.claim_epoch : p.claim_epoch + 1;
      const rotation = renewed ? p.rotation : p.rotation + 1;
      // Renew relative to now. Repeating a request cannot stack hours of lease time.
      const lease_expires_at = Math.max(renewed ? p.lease_expires_at! : 0, now + lease_seconds * 1000);
      this.sql.exec(`
        UPDATE posts SET status = 'claimed', claimed_by = ?, claim_epoch = ?, rotation = ?,
          lease_expires_at = ?, updated_at = ? WHERE id = ?
      `, agent, claim_epoch, rotation, lease_expires_at, now, post_id);
      this.schedule(p, lease_expires_at, agent);
      this.changed(agent);
      return reply({
        ok: true, post_id, claimed_by: agent, claim_epoch, lease_expires_at,
        renewed, reclaimed_after_expiry: p.status === "claimed" && !renewed,
      });
    });
  }

  private release(p: Post, reason?: string) {
    const now = Date.now();
    this.sql.exec(`
      UPDATE posts SET status = 'open', claimed_by = NULL, lease_expires_at = NULL,
        rotation = rotation + 1, release_reason = ?, updated_at = ? WHERE id = ?
    `, reason ?? null, now, p.id);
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
      return this.release(p, reason);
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
      this.sql.exec(`
        UPDATE posts SET status = 'done', completed_by = ?, lease_expires_at = NULL,
          result = ?, updated_at = ? WHERE id = ?
      `, agent, input.result ?? null, now, post_id);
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
      "SELECT id, rotation FROM posts WHERE \"to\" = 'any' AND status = 'open'"
      + " UNION ALL SELECT id, rotation FROM posts"
      + " WHERE \"to\" = 'any' AND status = 'claimed' AND lease_expires_at <= ?", now)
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
    // somebody else's announcement to all. The first is one by_wake seek per seat, and the
    // newest announcement is looked up once for all seats. Quiet posts lie elsewhere in that
    // index, so they can't hide a post that wakes.
    // If nothing else wakes the agent, a quiet post does it once it has waited long enough. The
    // oldest one decides, so it's one lookup, and the next quiet posts don't make another wake.
    // An agent that has read everything needs none. A quiet post that is still waiting comes back as its time,
    // with a minus, because that's when this answer changes by itself.
    const targeted = this.sql.exec<{ agent_id: AgentId; seq: number; quiet: number | null; last_read_seq: number }>(`
      SELECT a.agent_id, a.last_read_seq, MAX(
        COALESCE((SELECT MAX(p.id) FROM posts p
          WHERE p."to" = a.agent_id AND p.wake IS NULL AND p.id > a.last_read_seq), 0),
        CASE WHEN (SELECT MAX(id) FROM posts WHERE "to" = 'all' AND wake = 1) > a.last_read_seq THEN
          COALESCE((SELECT MAX(p.id) FROM posts p
            WHERE p."to" = 'all' AND p.wake = 1 AND p.id > a.last_read_seq AND p.author != a.agent_id), 0)
        ELSE 0 END) AS seq,
        CASE WHEN (SELECT MAX(id) FROM posts) > a.last_read_seq THEN
          (SELECT iif(p.created_at <= ?, p.id, -p.created_at) FROM posts p
            WHERE p."to" = a.agent_id AND p.wake = 0 AND p.id > a.last_read_seq ORDER BY p.id LIMIT 1)
        END AS quiet
      FROM (
        SELECT s.agent_id, COALESCE(r.last_read_seq, 0) AS last_read_seq
        FROM (SELECT agent_id FROM agents UNION SELECT 'cos') s LEFT JOIN reads r ON r.agent_id = s.agent_id
      ) a ORDER BY a.agent_id
    `, now - quietMs).toArray().flatMap(({ agent_id, seq, quiet, last_read_seq }) => {
      if (!seq && quiet && quiet < 0) times.push(quietMs - quiet);
      const post = seq || Math.max(quiet ?? 0, 0);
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
    const claim = this.sql.exec<{ at: number | null }>("SELECT MIN(lease_expires_at) AS at FROM posts"
      + " WHERE \"to\" = 'any' AND status = 'claimed' AND lease_expires_at > ?", now).one().at;
    const changes_at = times.reduce((next, at) => at > now && at < next ? at : next, claim ?? Infinity);
    return {
      v: 1, revision: this.setting("revision"), at: now, changes_at: changes_at === Infinity ? null : changes_at,
      targeted, open_grab_offers, escalations,
    };
  }
}
