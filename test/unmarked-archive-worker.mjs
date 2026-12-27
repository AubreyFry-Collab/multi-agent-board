// Local Wrangler entry whose boards never record that they were archived, as a board
// archived before boards kept that marker would be. Only the registry knows, which
// lets tests prove that the tool layer alone stops an archived project from acknowledging.
import worker, { ProjectBoard as Board } from "../src/index.ts";
export { ProjectRegistry } from "../src/index.ts";

export class ProjectBoard extends Board {
  archive() {
    return { data: { ok: true }, status: 200 };
  }
}

export default worker;
