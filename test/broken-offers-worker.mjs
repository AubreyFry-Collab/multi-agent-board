// Local Wrangler entry whose board cannot look up offers while the newest post is
// titled "break offers". A read then fails after its page has been selected, which
// lets tests prove that a response that was never assembled wrote no receipt.
import worker, { ProjectBoard as Board } from "../src/index.ts";
export { ProjectRegistry } from "../src/index.ts";

export class ProjectBoard extends Board {
  currentOffers() {
    const [newest] = this.ctx.storage.sql.exec("SELECT title FROM posts ORDER BY id DESC LIMIT 1").toArray();
    if (newest?.title === "break offers") throw new Error("offer lookup failed");
    return super.currentOffers();
  }
}

export default worker;
