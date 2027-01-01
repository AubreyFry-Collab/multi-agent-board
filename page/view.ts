// What the page says about each project. Pure rules, without storage, network or the browser.
import type { Overview } from "../src/contract";

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
// When the page speaks up. Change these numbers to make it more or less patient.
export const times = {
  unread: 15 * minute, quiet: 30 * minute, stuck: 2 * hour, untaken: 2 * hour, old: 2 * hour,
  // An agent that's active elsewhere never rests for long. A task that it has left alone for a day shows up anyway.
  forgotten: day,
};

export type Project = {
  project_id: string; name: string; repo: string | null; status: string;
  reported_at?: number | null; overview?: Overview | null;
};
// Everything in a zone belongs to one owner, who also answers its questions. projects is null if the zone
// didn't answer.
// refused is what the zone has refused its bots.
export type Refused = { agent_id: string; since: number; last_at: number; count: number };
export type Zone = { id: string; name: string; owner: string; projects: Project[] | null; refused?: Refused[] };

type Task = Overview["open"][number];
type Agent = Overview["agents"][number];
type Finished = Overview["finished"][number];
type Judgment = {
  note: "sent" | "queued" | "unread" | "free" | "working" | "waiting" | "quiet" | "stuck" | "silent" | "answered";
  since: number; alarm?: boolean; waits_for?: string; unknown?: boolean;
};

const rest = (total: number, shown: number) => Math.max(0, total - shown);
const last = (...at: (number | null | undefined)[]) => Math.max(...at.map(time => time ?? 0));
// An agent that rests should have read it by now. Its rest counts from its last change to idle or offline.
const isLate = (sent: number, rests: number | null | undefined, now: number) => now - last(sent, rests) >= times.unread || now - sent >= times.forgotten;

// The one that the agent waits for: the newest open work that it has given out for this task. Work that
// doesn't say what it's for doesn't count, or it would hide that this task is stuck.
function waitsFor(agent: string, task: Task, { open, questions }: Overview) {
  const given = [...questions.map(q => ({ ...q, to: "operator" })), ...open.filter(p => p.status !== "answered")]
    .filter(p => p.from === agent && p.to !== agent && p.part_of === task.id);
  return given.sort((a, b) => b.id - a.id)[0]?.to;
}

export function judge(task: Task, overview: Overview, now: number): Judgment {
  const { created_at, news_at } = task;
  if (task.status === "answered") return { note: "answered", since: news_at };

  if (task.to === "any") {
    if (task.status === "claimed" && (task.lease_expires_at ?? 0) > now) return { note: "working", since: news_at };
    // Given back or run out of time, it's free again from then on.
    const since = last(news_at, task.lease_expires_at);
    return { note: "free", since, alarm: now - since >= times.untaken };
  }

  const agent: Agent | undefined = overview.agents.find(a => a.agent_id === task.to);
  const status = agent?.status ?? null;
  if (status === "busy") {
    const active = last(created_at, news_at, agent?.acted_at, agent?.since);
    if (now - active < times.stuck) return { note: task.started ? "working" : "queued", since: active };
    const waits_for = task.started ? waitsFor(task.to, task, overview) : undefined;
    return waits_for ? { note: "waiting", since: news_at, waits_for } : { note: "silent", since: active, alarm: true };
  }

  // Idle, offline, or nobody knows. Then only the time counts.
  const known = status === null ? { unknown: true } : {};
  const rests = agent?.since;
  if (!task.started) {
    const late = isLate(created_at, rests, now);
    return { note: late ? "unread" : "sent", since: created_at, ...(late && { alarm: true }), ...known };
  }
  const waits_for = waitsFor(task.to, task, overview);
  if (waits_for) return { note: "waiting", since: news_at, waits_for, ...known };
  const still = now - last(news_at, rests);
  if (still >= times.stuck || now - news_at >= times.forgotten) return { note: "stuck", since: news_at, alarm: true, ...known };
  return { note: still >= times.quiet ? "quiet" : "working", since: news_at, ...known };
}

// A whole commit ID fills a line and tells a person nothing. Seven characters are enough to find the commit.
const short = (text: string) => text.replace(/\b[0-9a-f]{40}\b/gi, id => id.slice(0, 7));
// Asking for changes ends a review, but what it was about goes on. If the one who asked for a review ends it,
// that's no result either. It's usually an old version.
const isRound = (p: Finished) => p.verdict === "change_first" || (["review", "run_sheet"].includes(p.kind) && p.closed_by === p.from);

// The one who asked for the review has to act, until the next version is out: a new task as a reply to this review.
const isNext = (p: Finished, { open, finished }: Overview) => p.verdict === "change_first"
  && ![...open, ...finished].some(next => next.part_of === p.id && next.from === p.from && next.created_at > p.closed_at);

// How it ended. A Worker from before 1.6.0 doesn't say it. A review that its reviewer has closed without a result isn't
// finished in the sense of approved, so the page only says who closed it.
const endOf = ({ kind, how }: Finished) => !how || (how === "finished" && ["review", "run_sheet"].includes(kind)) ? "done" as const : how;

// Agents write titles. One that shows nothing is as good as none.
const titleOf = (title: string | null) => title !== null && /[^\s\p{Cc}\p{Cf}]/u.test(title) ? short(title) : null;

// Only a checked repository name gets into a link.
function githubRepo(repo: string | null) {
  const [owner = "", name = "", ...rest] = (repo ?? "").split("/");
  const ok = /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && /^[\w.-]+$/.test(name) && !/^\.+$/.test(name) && !rest.length;
  return ok ? `${owner}/${name}` : null;
}

// Only a number from the title and a checked repository name get into a link.
export function pullRequest(title: string | null, repo: string | null) {
  const number = /\bPR #?(\d{1,6})\b/i.exec(title ?? "")?.[1];
  const checked = githubRepo(repo);
  return number && checked ? { number: Number(number), url: `https://github.com/${checked}/pull/${Number(number)}` } : null;
}

// HEAD is the default branch, whatever that branch is called.
export function brainFile(repo: string | null) {
  const checked = githubRepo(repo);
  return checked ? `https://github.com/${checked}/blob/HEAD/BRAIN.md` : null;
}

function project(zone: Zone, { project_id, name, repo, reported_at, overview }: Project, now: number) {
  const old = !overview || now - (reported_at ?? 0) > times.old;
  const base = { zone: zone.id, zone_name: zone.name, owner: zone.owner, id: project_id, name, repo, brain: brainFile(repo), reported_at: reported_at ?? null, old, lead: overview?.lead ?? "claude1" };
  if (!overview) {
    return {
      ...base, state: "old" as const, tracked: false, questions: [], more_questions: 0, doing: [], more: 0, reported: [], more_answered: 0,
      plan: null, done: [], rounds: [], mail: [], agents: [],
    };
  }

  const entry = ({ id, title, from, created_at, part_of }: { id: number; title: string | null; from: string; created_at: number; part_of: number | null }) =>
    ({ id, title: titleOf(title), from, created_at, part_of, pr: pullRequest(title, repo) });
  const questions = overview.questions.map(q => ({ ...entry(q), text: short(q.text) }));
  const cards = overview.open.map(p => ({
    ...entry(p), kind: p.kind, to: p.to, by: p.status === "claimed" ? p.claimed_by : p.to === "any" ? null : p.to, ...judge(p, overview, now),
  }));
  const changes = overview.finished.filter(p => isNext(p, overview)).map(p => ({
    ...entry(p), kind: p.kind, to: p.to, by: p.from, note: "changes" as const, since: p.closed_at, waits_for: undefined, unknown: undefined,
    asked_by: p.closed_by, about: p.about ?? null, alarm: now - p.closed_at >= times.forgotten,
  }));
  // Somebody has reported, and nobody has said that it's finished. The page can't know that, so it counts as neither.
  const reported = cards.filter(c => c.note === "answered").sort((a, b) => b.since - a.since);
  // If it's a task that waits for the agent, its own card says so already. A busy agent reads its mail when it's done.
  const mail = overview.agents.filter(a => a.unread_since && a.status !== "busy" && isLate(a.unread_since, a.since, now)
    && !cards.some(c => c.note === "unread" && c.to === a.agent_id)).map(a => ({ agent: a.agent_id, since: a.unread_since!, unknown: a.status === null }));
  const doing = [...cards.filter(c => c.note !== "answered"), ...changes].sort((a, b) => Number(b.alarm ?? 0) - Number(a.alarm ?? 0) || b.since - a.since);
  const close = (p: Finished) => ({ ...entry(p), at: p.closed_at, by: p.closed_by, in: p.closed_in, how: endOf(p), verdict: p.verdict, about: p.about ?? null });
  const newest = (a: { at: number }, b: { at: number }) => b.at - a.at;
  const rounds = overview.finished.filter(p => isRound(p) && !isNext(p, overview)).map(close).sort(newest);
  const done = [
    ...overview.finished.filter(p => !isRound(p)).map(close),
    ...overview.questions_closed.map(p => ({ ...entry(p), at: p.closed_at, by: p.closed_by, in: p.closed_in, how: "question" as const, verdict: null, about: null })),
  ].sort(newest);
  const state = overview.questions_total ? "asked" : old ? "old" : doing.some(c => c.alarm) || mail.length ? "stuck" : doing.length ? "ok" : "done";
  return {
    ...base, state: state as "asked" | "old" | "stuck" | "ok" | "done",
    // A project whose guide doesn't know questions yet never asks one. The page can't tell, so it says so.
    tracked: Boolean(overview.questions_total || overview.questions_closed.length || overview.plan),
    questions, more_questions: rest(overview.questions_total, questions.length),
    doing, more: rest(overview.open_total, overview.open.filter(p => p.status !== "answered").length),
    reported, more_answered: rest(overview.answered_total, overview.open.filter(p => p.status === "answered").length),
    plan: overview.plan && { from: overview.plan.from, at: overview.plan.created_at, lines: overview.plan.lines.map(short), more: rest(overview.plan.lines_total, overview.plan.lines.length) },
    done, rounds, mail,
    agents: overview.agents.map(({ agent_id, status, since, acted_at }) => {
      const own = doing.filter(c => c.by === agent_id);
      const card = own.find(c => c.alarm) ?? own.sort((a, b) => b.id - a.id)[0];
      return { id: agent_id, status, since, acted_at, task: card ? { id: card.id, title: card.title, note: card.note, alarm: card.alarm ?? false } : null };
    }),
  };
}

// you is the name of the one who looks. Only the questions in their own zones are for them.
export function view(zones: Zone[], you: string, now: number) {
  // The order in the settings gives each owner a color that stays the same for everybody who looks.
  const colors = [...new Set(zones.map(zone => zone.owner))];
  zones = [...zones.filter(zone => zone.owner === you), ...zones.filter(zone => zone.owner !== you)];
  const projects = zones.flatMap(zone => (zone.projects ?? []).filter(p => p.status === "active").map(p => {
    // One project that makes no sense, for example from a newer board, must not hide the others.
    try {
      return project(zone, p, now);
    } catch {
      return project(zone, { ...p, overview: null }, now);
    }
  }));
  return {
    now, projects,
    owners: [...new Set(zones.map(zone => zone.owner))].map(owner => {
      const own = zones.filter(zone => zone.owner === owner);
      return {
        name: owner, you: owner === you, color: colors.indexOf(owner),
        // Only then may the page say that there are no questions for this owner.
        complete: own.every(zone => zone.projects !== null) && projects.every(p => p.owner !== owner || !p.old),
        silent: own.filter(zone => zone.projects === null).map(zone => zone.name),
        empty: own.filter(zone => zone.projects !== null && !projects.some(p => p.zone === zone.id)).map(zone => zone.name),
        refused: own.flatMap(zone => (zone.refused ?? []).filter(r => now - r.last_at < day)
          .map(({ agent_id, since, last_at, count }) => ({ zone: zone.name, id: agent_id, since, at: last_at, count }))),
      };
    }),
  };
}
