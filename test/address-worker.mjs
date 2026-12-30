// Local Wrangler entry that shows when the Worker looks up a board, and can hold up, break or age one.
import worker, { ProjectBoard as Board, ProjectRegistry as Registry } from "../src/index.ts";

const now = Date.now;
let later = 0;
Date.now = () => now() + later;

export class ProjectRegistry extends Registry {
  looked = 0;
  lookup(id) {
    this.looked++;
    return super.lookup(id);
  }
  lookups() {
    const { looked } = this;
    this.looked = 0;
    return looked;
  }
  address(id) { return super.lookup(id)?.board_name; }
}

export class ProjectBoard extends Board {
  seen = 0;
  // The next call waits here until release(), either before the board sees it or with its finished answer.
  hold() { this.gate = this.closed(); }
  holdAnswer() { this.exit = this.closed(); }
  closed() { return new Promise(resolve => { this.go = resolve; setTimeout(resolve, 5000); }); }
  async pass(door) {
    const closed = this[door];
    if (!closed) return;
    this[door] = null;
    this.held = true;
    await closed;
    this.held = false;
  }
  // The board is already empty, but the registry hasn't heard of it yet.
  async purge() {
    super.purge();
    await this.pass("exit");
  }
  waiting() { return !!this.held; }
  release() { this.go(); }
  break() { this.broken = true; }
  // A board that still runs the version from before doesn't say if it's active.
  age() { this.old = true; }
  calls() {
    const { seen } = this;
    this.seen = 0;
    return seen;
  }
}
for (const name of ["read", "open", "listAgents", "register", "heartbeat", "post", "claim", "finish"]) {
  ProjectBoard.prototype[name] = async function (...args) {
    this.seen++;
    await this.pass("gate");
    if (this.broken) {
      this.broken = false;
      throw new Error("board RPC failed");
    }
    const answer = Board.prototype[name].apply(this, args);
    if (this.old) delete answer.archived;
    await this.pass("exit");
    return answer;
  };
}

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    const [, control, action] = pathname.split("/");
    if (control !== "control") return worker.fetch(request, env);
    const registry = env.REGISTRY.getByName("registry"), project = searchParams.get("project");
    if (action === "wait") later += Number(searchParams.get("ms"));
    else if (action === "lookups") return Response.json(await registry.lookups());
    else if (action === "address") return Response.json(await registry.address(project));
    else return Response.json(await env.BOARD.getByName(searchParams.get("board"))[action]() ?? true);
    return Response.json(true);
  },
};
