import { DurableObject } from "cloudflare:workers";
import { error, overviewSchema, reply, type Env, type Overview, type Project, type Reply } from "./contract";

const projectColumns = "project_id, name, repo, description, status, created_at, archived_at";

// How far the registry knows a board: the board's own count of changes, its newest post, and the time.
export type Reported = { revision: number; newest: number; reported_at: number };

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
        overview_at INTEGER
      )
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
  }

  // Only lifecycle changes for the same ID wait for a board RPC. Each caller
  // gets its own failure, and the next operation rechecks the committed state.
  private async change(id: string, run: () => Reply | Promise<Reply>) {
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
    return this.sql.exec<{ project_id: string; board_name: string } & Reported>(`
      SELECT project_id, COALESCE(board_name, project_id) AS board_name, COALESCE(overview_revision, 0) AS revision,
        COALESCE(overview_post, 0) AS newest, COALESCE(overview_at, 0) AS reported_at
      FROM projects WHERE status = 'active' ORDER BY project_id
    `).toArray().map(board => ({ ...board, archiving: this.changes.has(board.project_id) }));
  }

  // Only a newer report of exactly this active board counts. So the order of two reports doesn't matter,
  // and a late one can't bring a deleted project back or reach a new project with the same ID.
  report(board_name: string, { revision, newest }: Omit<Reported, "reported_at">, overview: Overview) {
    // A report that isn't what it should be is dropped, but counts as received. Otherwise the board
    // would send it again with every poll.
    const { data } = overviewSchema.safeParse(overview);
    this.sql.exec(`
      UPDATE projects SET overview = ?, overview_revision = ?, overview_post = ?, overview_at = ?
      WHERE project_id = ? AND COALESCE(board_name, project_id) = ? AND status = 'active'
        AND COALESCE(overview_revision, 0) < ?
    `, data ? JSON.stringify(data) : null, revision, newest, Date.now(), board_name.split(":")[0]!, board_name, revision);
  }

  // An archived board refuses every post, so nobody could close what it last reported as open.
  overview() {
    return this.sql.exec<{ project_id: string; name: string; repo: string | null; status: string; reported_at: number | null; overview: string | null }>(
      "SELECT project_id, name, repo, status, overview_at AS reported_at, overview FROM projects ORDER BY project_id"
    ).toArray().map(({ overview, reported_at, ...project }) => project.status === "active"
      ? { ...project, reported_at, overview: overview === null ? null : JSON.parse(overview) as Overview } : project);
  }

  lookup(id: string) {
    return this.sql.exec<{ status: string; board_name: string }>(
      "SELECT status, COALESCE(board_name, project_id) AS board_name FROM projects WHERE project_id = ?", id
    ).toArray()[0];
  }
}
