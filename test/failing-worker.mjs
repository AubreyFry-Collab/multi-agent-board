// Local Wrangler entry for exercising RPC rejection paths without production hooks.
import worker, { ProjectRegistry as Registry } from "../src/index.ts";
export { ProjectBoard } from "../src/index.ts";

const fail = async () => { throw new Error("private RPC details"); };
const failing = env => ({
  ...env,
  BOARD: { getByName: name => name.startsWith("broken:") ? { pending: fail, listAgents: fail } : env.BOARD.getByName(name) },
});

// The registry asks the boards for a poll, the Worker for everything else.
export class ProjectRegistry extends Registry {
  constructor(ctx, env) { super(ctx, failing(env)); }
}

export default { fetch: (request, env) => worker.fetch(request, failing(env)) };
