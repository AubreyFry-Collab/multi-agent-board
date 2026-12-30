// Local Wrangler entry whose boards never record that they were archived, as a board
// archived before boards kept that marker would be. Only the registry knows, which
// lets tests prove that the tool layer alone stops an archived project from acknowledging.
import worker, { ProjectBoard as Board } from "../src/index.ts";
export { ProjectRegistry } from "../src/index.ts";

const now = Date.now;
let later = 0;
Date.now = () => now() + later;

export class ProjectBoard extends Board {
  archive() {
    return { data: { ok: true }, status: 200 };
  }
}

export default {
  async fetch(request, env) {
    const response = await worker.fetch(request, env);
    // Such a project was archived long ago, so no copy of the Worker still remembers it as active.
    if (new URL(request.url).pathname.endsWith("/archive")) later = 5 * 60_000;
    return response;
  },
};
