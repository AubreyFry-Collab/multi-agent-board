// Local Wrangler entry for exercising RPC rejection paths without production hooks.
import worker from "../src/index.ts";
export { ProjectBoard, ProjectRegistry } from "../src/index.ts";

export default {
  fetch(request, env) {
    const fail = async () => { throw new Error("private RPC details"); };
    const BOARD = {
      getByName(name) {
        return name.startsWith("broken:") ? { pending: fail, listAgents: fail } : env.BOARD.getByName(name);
      },
    };
    return worker.fetch(request, { ...env, BOARD });
  },
};
