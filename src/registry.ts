import { DurableObject } from "cloudflare:workers";
import { error, inTime, overviewSchema, reply, type Env, type Overview, type Project, type Reply, type Wakes } from "./contract";
import type { ProjectBoard } from "./board";
import type { Bot } from "./rules.mjs";
import { count, counted, keepable, mistake, newer, read, reason, same, stored } from "./wakes";

const projectColumns = "project_id, name, repo, description, status, created_at, archived_at";

// How far the registry knows a board: the board's own count of changes, its newest post, and the time.
// And which version wrote that report: an empty text if it doesn't say, and null if there's no report that can be read.
export type Reported = { revision: number; newest: number; reported_at: number; version: string | null };

type Active = { project_id: string; board_name: string; wakes: string | null; checked_at: number } & Reported;

export class ProjectRegistry extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly changes = new Map<string, Promise<Reply>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo TEXT,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        archived_at INTEGER,
        board_name TEXT,
        overview TEXT,
        overview_revision INTEGER,
        overview_post INTEGER,
        overview_at INTEGER,
        wakes TEXT,
        checked_at INTEGER,
        wakes_check TEXT
      )
    `);
    // What the zone refused its bots. The one log that a bot can't change.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS refused (
        agent_id TEXT PRIMARY KEY, since INTEGER NOT NULL, last_at INTEGER NOT NULL, count INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
    // Existing projects keep their original board, named after the project ID.
    const columns = this.sql.exec<{ name: string }>("PRAGMA table_info(projects)").toArray();
    if (!columns.some(column => column.name === "board_name")) {
      this.sql.exec("ALTER TABLE projects ADD COLUMN board_name TEXT");
    }
    // What each board last reported. In the project's own row, so it goes when the project goes,
    // also if an older Worker deletes it.
    if (!columns.some(column => column.name === "overview")) {
      this.sql.exec(`
        ALTER TABLE projects ADD COLUMN overview TEXT;
        ALTER TABLE projects ADD COLUMN overview_revision INTEGER;
        ALTER TABLE projects ADD COLUMN overview_post INTEGER;
        ALTER TABLE projects ADD COLUMN overview_at INTEGER;
      `);
    }
    if (!columns.some(column => column.name === "wakes")) {
      this.sql.exec(`
        ALTER TABLE projects ADD COLUMN wakes TEXT;
        ALTER TABLE projects ADD COLUMN checked_at INTEGER;
        ALTER TABLE projects ADD COLUMN wakes_check TEXT;
      `);
    }
  }

  // Only lifecycle changes for the same ID wait for a board RPC. Each caller
  // gets its own failure, and the next operation rechecks the committed state.
  private started = 0;
  private async change(id: string, run: () => Reply | Promise<Reply>) {
    this.started++;
    const previous = this.changes.get(id) ?? Promise.resolve();
    const current = previous.then(run, run);
    this.changes.set(id, current);
    try {
      return await current;
    } finally {
      if (this.changes.get(id) === current) this.changes.delete(id);
    }
  }

  create(p: Project) {
    return this.change(p.project_id, () => {
      // Publish a fresh address in the insert itself. A failed create cannot
      // reopen a purged board, and in-flight RPCs keep their original destination.
      const boardName = `${p.project_id}:${crypto.randomUUID()}`;
      const project = this.sql.exec(`
        INSERT INTO projects (project_id, name, repo, description, created_at, board_name)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING ${projectColumns}
      `, p.project_id, p.name ?? p.project_id, p.repo ?? null, p.description ?? null, Date.now(), boardName).toArray()[0];
      return project ? reply(project, 201) : error(409, "project_exists");
    });
  }

  archive(id: string) {
    return this.change(id, async () => {
      const board = this.lookup(id);
      if (!board) return error(404, "project_not_found");
      // Mark the board first so mutations racing the registry update are rejected there.
      await this.env.BOARD.getByName(board.board_name).archive();
      const project = this.sql.exec(`
        UPDATE projects SET status = 'archived', archived_at = COALESCE(archived_at, ?)
        WHERE project_id = ? RETURNING ${projectColumns}
      `, Date.now(), id).one();
      return reply(project);
    });
  }

  deleteProject(id: string) {
    // Keep the archived row until the purge succeeds so either step can be retried.
    return this.change(id, async () => {
      const board = this.lookup(id);
      if (!board) return error(404, "project_not_found");
      if (board.status !== "archived") return error(409, "project_not_archived");
      await this.env.BOARD.getByName(board.board_name).purge();
      this.sql.exec("DELETE FROM projects WHERE project_id = ?", id);
      return reply({ deleted: true, project_id: id });
    });
  }

  list() {
    return reply({ projects: this.sql.exec(`SELECT ${projectColumns} FROM projects ORDER BY project_id`).toArray() });
  }

  activeBoards() {
    return this.sql.exec<Active>(`
      SELECT project_id, COALESCE(board_name, project_id) AS board_name, COALESCE(overview_revision, 0) AS revision,
        COALESCE(overview_post, 0) AS newest, COALESCE(overview_at, 0) AS reported_at,
        iif(overview IS NULL, NULL, COALESCE(json_extract(overview, '$.version'), '')) AS version,
        wakes, COALESCE(checked_at, 0) AS checked_at
      FROM projects WHERE status = 'active' ORDER BY project_id
    `).toArray().map(board => ({ ...board, archiving: this.changes.has(board.project_id) }));
  }

  // The answer to a poll, from what the boards have reported. Only a few of them have to be asked.
  async poll() {
    const boards = this.activeBoards(), { started } = this;
    const found = await Promise.all(boards.map(board => this.answer(board)));
    // One slow board holds up all answers. If a project was archived or replaced meanwhile, its answer is nobody's
    // anymore, also if it came long before. Then the project counts as failed for this poll.
    const now = this.started === started ? null : new Set(this.activeBoards().flatMap(b => b.archiving ? [] : [b.board_name]));
    const answers = found.map((answer, i) => !now || now.has(boards[i]!.board_name) ? answer : null);
    return {
      polled_projects: answers.filter(answer => answer !== null).length,
      failed_projects: boards.flatMap(({ project_id }, i) => answers[i] === null ? [project_id] : []),
      targeted: answers.flatMap(a => a?.targeted ?? []),
      open_grab_offers: answers.flatMap(a => a?.open_grab_offers ?? []),
      escalations: answers.flatMap(a => a?.escalations ?? []),
    };
  }

  private async answer({ archiving, ...board }: Active & { archiving: boolean }) {
    // The archive may have stalled the board itself. Report it as unavailable
    // so the poller keeps its retry history if the archive fails.
    if (archiving) return null;
    const { project_id, board_name, revision, newest, reported_at, version } = board;
    const kept = stored(board), why = reason(kept, board.checked_at, Date.now());
    if (kept && !why) return kept;
    let answer;
    try {
      answer = await inTime(this.env.BOARD.getByName(board_name).pending(project_id, { revision, newest, reported_at, version }) as unknown as Promise<ReturnType<ProjectBoard["pending"]>>);
    } catch {
      return null;
    }
    // Meanwhile, a report may have come in. Or the project was replaced, and nothing of this answer belongs into its row.
    const row = this.sql.exec<Pick<Active, "wakes" | "revision" | "board_name"> & { wakes_check: string | null }>(`
      SELECT COALESCE(board_name, project_id) AS board_name, COALESCE(overview_revision, 0) AS revision, wakes, wakes_check
      FROM projects WHERE project_id = ? AND status = 'active'
    `, project_id).toArray()[0];
    if (row?.board_name !== board_name) return null;
    // A board that still runs an older version, for example during an update, is asked every time.
    if (!("v" in answer)) return answer as Wakes;
    const fresh = read(answer, project_id);
    if (!fresh) return null;
    // What the zone would say now. A report that has come in meanwhile counts, too.
    const last = stored(row), now = Date.now();
    const text = newer(fresh, last) && (!last || why === "check" || !same(fresh, last)) ? keepable(fresh) : null;
    const wrong = mistake(last, fresh, answer);
    if (text || wrong) {
      try {
        this.sql.exec("UPDATE projects SET wakes = COALESCE(?1, wakes), checked_at = iif(?1 IS NULL, checked_at, ?2), wakes_check = ?3 WHERE project_id = ?4",
          text, Math.min(now, fresh.at), wrong ? count(row.wakes_check, wrong, now, fresh.revision) : row.wakes_check, project_id);
      } catch {
        // For example because the day's writes are used up. The poll has its answer, and the zone asks again next time.
        console.error("wakes_not_kept");
      }
    }
    return fresh;
  }

  // Only a newer report of exactly this active board counts. So the order of two reports doesn't matter,
  // and a late one can't bring a deleted project back or reach a new project with the same ID.
  report(board_name: string, { revision, newest }: Omit<Reported, "reported_at" | "version">, overview: Overview, wakes?: Wakes) {
    const project_id = board_name.split(":")[0]!, now = Date.now();
    const row = this.sql.exec<Pick<Active, "wakes" | "revision">>(`
      SELECT COALESCE(overview_revision, 0) AS revision, wakes FROM projects
      WHERE project_id = ? AND COALESCE(board_name, project_id) = ? AND status = 'active'
    `, project_id, board_name).toArray()[0];
    if (!row) return;
    // Each part has its own order. The zone may have asked the board already and know more than this report.
    const told = wakes && read(wakes, project_id);
    const text = told?.revision === revision && newer(told, stored(row)) ? keepable(told) : null;
    const ahead = Number(revision > row.revision);
    if (!ahead && text === null) return;
    // A report that isn't what it should be is dropped, but counts as received. Otherwise the board
    // would send it again with every poll.
    const { data } = overviewSchema.safeParse(overview);
    this.sql.exec(`
      UPDATE projects SET overview = iif(?1, ?2, overview), overview_revision = iif(?1, ?3, overview_revision),
        overview_post = iif(?1, ?4, overview_post), overview_at = iif(?1, ?5, overview_at),
        wakes = COALESCE(?6, wakes), checked_at = iif(?6 IS NULL, checked_at, ?8) WHERE project_id = ?7
    `, ahead, data ? JSON.stringify(data) : null, revision, newest, now, text, project_id, Math.min(now, told?.at ?? now));
  }

  // After a quiet day, the count begins again.
  refuse(bot: Bot, count: number) {
    const now = Date.now(), dayAgo = now - 24 * 60 * 60_000;
    this.sql.exec(`
      INSERT INTO refused VALUES (?1, ?2, ?2, ?3) ON CONFLICT DO UPDATE SET last_at = ?2,
        since = iif(last_at < ?4, ?2, since), count = iif(last_at < ?4, 0, count) + ?3
    `, bot, now, count, dayAgo);
  }

  // An archived board refuses every post, so nobody could close what it last reported as open.
  overview() {
    const refused = this.sql.exec<{ agent_id: Bot; since: number; last_at: number; count: number }>("SELECT * FROM refused ORDER BY agent_id").toArray();
    return { refused, projects: this.sql.exec<{ project_id: string; name: string; repo: string | null; status: string; reported_at: number | null; overview: string | null; checked_at: number | null; wakes_check: string | null }>(
      "SELECT project_id, name, repo, status, overview_at AS reported_at, overview, checked_at, wakes_check FROM projects ORDER BY project_id"
    ).toArray().map(({ overview, reported_at, checked_at, wakes_check, ...project }) => project.status === "active" ? {
      ...project, reported_at, overview: overview === null ? null : JSON.parse(overview) as Overview,
      wakes_check: { checked_at, ...counted(wakes_check) },
    } : project) };
  }

  lookup(id: string) {
    return this.sql.exec<{ status: string; board_name: string }>(
      "SELECT status, COALESCE(board_name, project_id) AS board_name FROM projects WHERE project_id = ?", id
    ).toArray()[0];
  }
}
