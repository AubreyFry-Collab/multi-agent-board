import { DurableObject } from "cloudflare:workers";
import { error, reply, type Project } from "./contract";

export class ProjectRegistry extends DurableObject {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo TEXT,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        archived_at INTEGER
      )
    `);
  }

  create(p: Project) {
    const project = this.sql.exec(`
      INSERT INTO projects (project_id, name, repo, description, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING *
    `, p.project_id, p.name ?? p.project_id, p.repo ?? null, p.description ?? null, Date.now()).toArray()[0];
    return project ? reply(project, 201) : error(409, "project_exists");
  }

  archive(id: string) {
    const project = this.sql.exec(`
      UPDATE projects SET status = 'archived', archived_at = COALESCE(archived_at, ?)
      WHERE project_id = ? RETURNING *
    `, Date.now(), id).toArray()[0];
    return project ? reply(project) : error(404, "project_not_found");
  }

  list() {
    return reply({ projects: this.sql.exec("SELECT * FROM projects ORDER BY project_id").toArray() });
  }

  activeIds() {
    return this.sql.exec<{ project_id: string }>(
      "SELECT project_id FROM projects WHERE status = 'active' ORDER BY project_id"
    ).toArray().map(row => row.project_id);
  }

  status(id: string) {
    return this.sql.exec<{ status: string }>(
      "SELECT status FROM projects WHERE project_id = ?", id
    ).toArray()[0]?.status;
  }
}
