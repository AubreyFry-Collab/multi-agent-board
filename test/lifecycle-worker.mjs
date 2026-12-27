// Start with an existing project in the pre-board_name registry schema.
import worker, { ProjectBoard as Board, ProjectRegistry as Registry } from "../src/index.ts";

export class ProjectRegistry extends Registry {
  constructor(ctx, env) {
    if (!ctx.storage.sql.exec("PRAGMA table_info(projects)").toArray().length) {
      ctx.storage.sql.exec(`
        CREATE TABLE projects (
          project_id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT, description TEXT,
          status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, archived_at INTEGER
        );
        INSERT INTO projects (project_id, name, created_at) VALUES ('slow', 'slow', 1);
      `);
    }
    super(ctx, env);
  }
}

export class ProjectBoard extends Board {
  // The test can release a blocked RPC without going through the registry.
  pause() { this.armed = true; }
  waiting() { return !!this.resume; }
  fail() { this.resume(); }
  async stall() {
    this.armed = false;
    this.blocked = new Promise(resolve => {
      const timer = setTimeout(resolve, 5000);
      this.resume = () => { clearTimeout(timer); resolve(); };
    });
    await this.blocked;
    this.resume = null;
    throw new Error("board RPC failed");
  }
  async pending(id) {
    await this.blocked;
    return super.pending(id);
  }
  archive() { return this.armed ? this.stall() : super.archive(); }
  purge() { return this.armed ? this.stall() : super.purge(); }
}

export default {
  async fetch(request, env) {
    const control = /^\/control\/(pause|waiting|fail)$/.exec(new URL(request.url).pathname);
    if (!control) return worker.fetch(request, env);
    const result = await env.BOARD.getByName("slow")[control[1]]();
    return Response.json(result ?? true);
  },
};
