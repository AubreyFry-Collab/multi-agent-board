import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { localWorker } from "./worker.mjs";

const projects = "/api/projects";
const poll = "/api/poll";

const cursorOf = async (request, p, agent) =>
  (await request("admin", p + "/agents")).agents.find(a => a.agent_id === agent).last_read_seq;
const rotationOf = async (request, project_id) => {
  const data = await request("poller", poll);
  return [...data.open_grab_offers, ...data.escalations].find(w => w.project_id === project_id)?.rotation;
};
const reg = (request, p, id, status = "idle") => request(id, p + "/agents", {
  harness: id.startsWith("claude") ? "claude" : id,
  session_id: id === "codex" ? crypto.randomUUID() : "session_test", status,
});
// An offer stays with one agent for 3 seconds here. The middle of the next agent's turn is far enough
// from both ends, also on a slow machine that runs all of these tests at once.
const NEXT_TURN = 4500;
async function board(t) {
  const request = await localWorker(fn => t.after(fn), {}, "zone-a", { windowSeconds: 3 });
  async function create(project_id) {
    const row = await request("admin", projects, { project_id, name: project_id }, 201);
    assert.equal(row.status, "active");
    return `${projects}/${project_id}`;
  }
  const post = (p, to, body = "untrusted text") =>
    request("codex", p + "/posts", { to, body }, 201);
  const register = (p, id, status) => reg(request, p, id, status);
  return { request, create, register, post };
}

// The shortest claim lasts 30 seconds. These tests wait for that side by side, and each has its own Worker.
describe("claims that run out", { concurrency: 5 }, () => {
  test("lease expiry, stale epoch, wrong holder, release and reclaim", async t => {
    const { request, create, register, post } = await board(t);
    const p = await create("lease");
    await register(p, "claude1");
    const url = p + "/posts/" + (await post(p, "any")).id;
    const claim = (agent, lease_seconds) => request(agent, url + "/claim", { lease_seconds });
    const offers = async () => (await request("poller", poll)).open_grab_offers.filter(w => w.project_id === "lease");
    const first = await claim("codex", 30);
    assert.equal((await offers()).length, 0);
    await delay(first.lease_expires_at - Date.now() + 200);
    assert.equal((await request("codex", url + "/complete", { claim_epoch: 1 }, 409)).error, "lease_expired");
    assert.equal((await offers())[0].agent_id, "claude1");
    const second = await claim("codex");
    assert.equal(second.claim_epoch, 2);
    assert.equal(second.reclaimed_after_expiry, true);
    for (const action of ["/complete", "/release"]) {
      await request("codex", url + action, { claim_epoch: 1 }, 409);
      await request("cursor", url + action, { claim_epoch: 2 }, 409);
    }
    await request("codex", url + "/release", { claim_epoch: 2, reason: "handoff" });
    const [released] = (await request("admin", p + "/posts")).posts;
    assert.equal(released.status, "open");
    assert.equal(released.claim_epoch, 2);
    assert.equal(released.claimed_by, null);
    assert.equal((await offers()).length, 1);
    const third = await claim("cursor");
    assert.equal(third.claim_epoch, 3);
    assert.equal(third.reclaimed_after_expiry, false);
    await request("cursor", url + "/complete", { claim_epoch: 3, result: "done" });
    assert.deepEqual(await offers(), []);
  });

  test("offer rotation deprioritizes previous holder after lease expiry and release, unless sole idle agent", async t => {
    const { request, create, register, post } = await board(t);
    const p = await create("deprioritize");
    const offersFor = async () => (await request("poller", poll)).open_grab_offers
      .filter(w => w.project_id === "deprioritize").map(w => w.agent_id);
    await register(p, "claude1");
    await register(p, "claude2");

    // (a) Lease expiry: claude1 lets lease expire while claude2 is idle -> claude2 offered first, then claude1.
    const post1 = await post(p, "any", "expire task");
    const claim1 = await request("claude1", p + "/posts/" + post1.id + "/claim", { lease_seconds: 30 });
    await delay(claim1.lease_expires_at - Date.now() + 150);
    assert.deepEqual(await offersFor(), ["claude2"]);
    await delay(claim1.lease_expires_at + NEXT_TURN - Date.now());
    assert.deepEqual(await offersFor(), ["claude1"]);
    // Complete post1 so it doesn't interfere with (b).
    const reclaim1 = await request("claude2", p + "/posts/" + post1.id + "/claim", { lease_seconds: 60 });
    await request("claude2", p + "/posts/" + post1.id + "/complete", { claim_epoch: reclaim1.claim_epoch, result: "done" });

    // (b) Release: claude1 releases while claude2 is idle -> claude2 offered first, then claude1.
    const post2 = await post(p, "any", "release task");
    const claim2 = await request("claude1", p + "/posts/" + post2.id + "/claim", { lease_seconds: 60 });
    const relAt = Date.now();
    await request("claude1", p + "/posts/" + post2.id + "/release", { claim_epoch: claim2.claim_epoch, reason: "handoff" });
    assert.deepEqual(await offersFor(), ["claude2"]);
    await delay(relAt + NEXT_TURN - Date.now());
    assert.deepEqual(await offersFor(), ["claude1"]);
    const reclaim2 = await request("claude2", p + "/posts/" + post2.id + "/claim", { lease_seconds: 60 });
    await request("claude2", p + "/posts/" + post2.id + "/complete", { claim_epoch: reclaim2.claim_epoch, result: "done" });

    // (b2) Admin force-release: claude1 is force-released while claude2 is idle -> claude2 offered first, then claude1.
    const post2b = await post(p, "any", "force-release task");
    const claim2b = await request("claude1", p + "/posts/" + post2b.id + "/claim", { lease_seconds: 60 });
    const forceAt = Date.now();
    await request("admin", p + "/posts/" + post2b.id + "/force-release", {
      claim_epoch: claim2b.claim_epoch, reason: "admin handoff",
    });
    assert.deepEqual(await offersFor(), ["claude2"]);
    await delay(forceAt + NEXT_TURN - Date.now());
    assert.deepEqual(await offersFor(), ["claude1"]);
    const reclaim2b = await request("claude2", p + "/posts/" + post2b.id + "/claim", { lease_seconds: 60 });
    await request("claude2", p + "/posts/" + post2b.id + "/complete", { claim_epoch: reclaim2b.claim_epoch, result: "done" });

    // (c) Sole idle agent: if claude2 is offline and claude1 releases, claude1 still gets offered.
    await request("claude2", p + "/agents/heartbeat", { status: "offline" });
    const post3 = await post(p, "any", "sole idle task");
    const claim3 = await request("claude1", p + "/posts/" + post3.id + "/claim", { lease_seconds: 60 });
    await request("claude1", p + "/posts/" + post3.id + "/release", { claim_epoch: claim3.claim_epoch, reason: "retry" });
    assert.deepEqual(await offersFor(), ["claude1"]);
  });

  test("an expired holder's release is rejected with lease_expired like complete", async t => {
    const request = await localWorker(fn => t.after(fn));
    const p = projects + "/expired-release";
    await request("admin", projects, { project_id: "expired-release" }, 201);
    const url = p + "/posts/" + (await request("codex", p + "/posts", { to: "any", body: "task" }, 201)).id;
    const claim = await request("codex", url + "/claim", { lease_seconds: 30 });
    await request("codex", url + "/release", { claim_epoch: claim.claim_epoch, reason: "early" });
    const again = await request("codex", url + "/claim", { lease_seconds: 30 });
    await delay(again.lease_expires_at - Date.now() + 200);
    assert.equal((await request("codex", url + "/release", { claim_epoch: again.claim_epoch }, 409)).error, "lease_expired");
    assert.equal((await request("codex", url + "/complete", { claim_epoch: again.claim_epoch }, 409)).error, "lease_expired");
    const [row] = (await request("admin", p + "/posts")).posts;
    assert.equal(row.status, "claimed");
    assert.equal(row.claimed_by, "codex");
    // Admin force-release still clears an expired claim.
    await request("admin", url + "/force-release", {});
    assert.equal((await request("admin", p + "/posts")).posts[0].status, "open");
  });

  for (const release of [true, false]) {
    test("a re-offered post below the read cursor is listed in offers after " + (release ? "release" : "lease expiry"), async t => {
      const request = await localWorker(fn => t.after(fn), {}, "zone-a", { windowSeconds: 3 });
      const id = release ? "reoffer-release" : "reoffer-expiry";
      const p = projects + "/" + id;
      await request("admin", projects, { project_id: id }, 201);
      await reg(request, p, "claude1");
      await reg(request, p, "codex");
      const low = await request("claude2", p + "/posts", { to: "any", body: "low" }, 201);
      // claude1 reads (and acknowledges) the open post, then codex claims it.
      assert.deepEqual((await request("claude1", p + "/posts")).posts.map(x => x.id), [low.id]);
      assert.equal(await cursorOf(request, p, "claude1"), low.id);
      const claim = await request("codex", p + "/posts/" + low.id + "/claim", { lease_seconds: 30 });
      // A later post moves claude1's cursor further.
      const high = await request("claude2", p + "/posts", { to: "all", body: "later" }, 201);
      await request("claude1", p + "/posts");
      assert.equal(await cursorOf(request, p, "claude1"), high.id);
      const before = await rotationOf(request, id);
      if (release) await request("codex", p + "/posts/" + low.id + "/release", { claim_epoch: claim.claim_epoch });
      else await delay(claim.lease_expires_at - Date.now() + 200);
      const polled = (await request("poller", poll)).open_grab_offers.find(w => w.project_id === id);
      assert.equal(polled.agent_id, "claude1");
      assert.equal(polled.post_id, low.id);
      assert.ok(Number.isSafeInteger(polled.rotation));
      if (release) assert.notEqual(polled.rotation, before);
      // The default read returns nothing new, but the offer is visible.
      const page = await request("claude1", p + "/posts");
      assert.deepEqual(page.posts, []);
      assert.deepEqual(page.offers.map(o => [o.id, o.rotation]), [[low.id, polled.rotation]]);
      // Other agents do not see claude1's offer, and admin reads carry no offers.
      assert.deepEqual((await request("codex", p + "/posts")).offers, []);
      assert.equal((await request("admin", p + "/posts")).offers, undefined);
    });
  }
});
