// Local Wrangler entry that reaches a ProjectBoard directly, bypassing the registry
// check in the REST/MCP layer, so tests can prove the board enforces archive itself.
import worker from "../src/index.ts";
export { ProjectBoard, ProjectRegistry } from "../src/index.ts";

export default {
  async fetch(request, env) {
    const match = /^\/direct\/([^/]+)\/([a-z-]+)$/.exec(new URL(request.url).pathname);
    if (!match) return worker.fetch(request, env);
    const board = env.BOARD.getByName(match[1]);
    const input = request.method === "POST" ? await request.json() : {};
    const agent = request.headers.get("x-agent") ?? "codex";
    let result;
    switch (match[2]) {
      case "register": result = await board.register(agent, input); break;
      case "heartbeat": result = await board.heartbeat(agent, input); break;
      case "post": result = await board.post(agent, input); break;
      case "claim": result = await board.claim(agent, input); break;
      case "complete": result = await board.finish(agent, "complete", input); break;
      case "release": result = await board.finish(agent, "release", input); break;
      case "force-release": result = await board.forceRelease(input.post_id, input.claim_epoch, input.reason); break;
      case "agents": result = await board.listAgents(); break;
      case "read": result = await board.read(agent, input); break;
      default: return Response.json({ error: "not_found" }, { status: 404 });
    }
    return Response.json(result.data, { status: result.status });
  },
};
