import { wakesSchema, type Wakes } from "./contract";

// What a zone remembers of a board's answer to the poll, when it has to ask again, and how often it was wrong.

// Every board is asked at least this often, even if nothing seems to have changed. That finds a report that got lost
// without an alarm. It's shorter than an offer (90 seconds), so that no agent misses its turn because of it.
export const checkMs = 60_000;
// A bigger answer isn't kept, so that one board can't slow down the whole zone. It's asked every time.
const maxLength = 200_000;

type Target = Wakes["targeted" | "open_grab_offers" | "escalations"][number];
const all = (w: Wakes): Target[] => [...w.targeted, ...w.open_grab_offers, ...w.escalations];

// Only a complete answer of exactly this project counts.
export function read(value: unknown, project_id: string) {
  const { data } = wakesSchema.safeParse(value);
  return data && all(data).every(t => t.project_id === project_id) && (data.changes_at === null || data.changes_at > data.at) ? data : null;
}

// revision is how far the overview is. An answer can be further, if the board said it itself, but never behind.
export function stored({ wakes, revision }: { wakes: string | null; revision: number }) {
  const kept = wakes === null ? null : JSON.parse(wakes) as Wakes;
  return kept?.v === 1 && kept.revision >= revision ? kept : null;
}

// Reports and answers can arrive in any order. The board's own numbers decide, never the time of arrival.
export const newer = (a: Wakes, b: Wakes | null) => !b || a.revision > b.revision || (a.revision === b.revision && a.at > b.at);

export const keepable = (w: Wakes) => { const text = JSON.stringify(w); return text.length > maxLength ? null : text; };

// Why the board has to be asked, or null if what we have still holds. checked_at is when the board said it, not when
// it arrived. Otherwise a report that was on its way for a while would count as new, and hide what came after it.
export function reason(kept: Wakes | null, checked_at: number, now: number) {
  if (!kept) return "unknown";
  if (kept.changes_at !== null && kept.changes_at <= now) return "time";
  return checked_at <= now && now < checked_at + checkMs ? null : "check";
}

const content = ({ targeted, open_grab_offers, escalations, changes_at }: Wakes) => JSON.stringify([targeted, open_grab_offers, escalations, changes_at]);
export const same = (a: Wakes, b: Wakes) => a.revision === b.revision && content(a) === content(b);

// Each answer of a board also shows if the zone was up to date. missed: a report of the board got lost. Only the board
// knows that, so it says so itself, and it counts even if a newer answer is already here. different: the board has
// reported everything, and still says something else than the zone. That must never happen. A report that is on its way
// is no mistake, and neither is a moment that came while the board was asked.
export function mistake(kept: Wakes | null, fresh: Wakes, { lost, reporting }: { lost: boolean; reporting: boolean }) {
  if (lost) return "missed";
  // A board of the version before doesn't say if it's reporting, for example during an update.
  if (reporting !== false || !kept || !newer(fresh, kept) || same(kept, fresh)) return null;
  return fresh.revision === kept.revision && kept.changes_at !== null && kept.changes_at <= fresh.at ? null : "different";
}

type Check = { missed: number; different: number; last_at?: number; cases?: { at: number }[] };
export function count(text: string | null, what: NonNullable<ReturnType<typeof mistake>>, now: number, revision: number) {
  // The Workers of December 29 and 30, 2026 compared every poll and need the other fields, so that going back works.
  const check = text !== null ? JSON.parse(text) as Check : {
    since: now, from_revision: revision, asked: { unknown: 0, time: 0, check: 0 },
    late: { count: 0, worst_ms: 0 }, time: { count: 0, worst_ms: 0 }, missed: 0, different: 0, cases: [],
  };
  return JSON.stringify({ ...check, [what]: check[what] + 1, last_at: now });
}
export function counted(text: string | null) {
  const { missed, different, last_at = 0, cases = [] } = text !== null ? JSON.parse(text) as Check : { missed: 0, different: 0 };
  // The older Workers note the time only with their cases.
  return { missed, different, last_at: Math.max(last_at, cases.at(-1)?.at ?? 0) || null };
}
