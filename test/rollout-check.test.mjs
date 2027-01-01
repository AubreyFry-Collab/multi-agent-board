import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { localWorker } from "./worker.mjs";

describe("rollout check", () => {
  let request, close;
  before(async () => { request = await localWorker(fn => { close = fn; }); });
  after(() => close?.());

  function settings(extra = {}) {
    const dir = mkdtempSync(join(tmpdir(), "rollout-"));
    const { poller: token } = request.tokens;
    const file = join(dir, "zone-a.env");
    writeFileSync(file, `BOARD_URL=${request.origin}\nTOKEN_POLLER=${token}\nALLOW_INSECURE_LOCALHOST=1\n`, { mode: 0o600 });
    const snapshot = join(dir, "snap.json");
    return { dir, token, file, snapshot, env: { ...process.env, ROLLOUT_CHECK_WAIT_MS: "0", ROLLOUT_CHECK_LIMIT_MS: "5000", BOARD_PRIVATE_CONFIG: resolve("test/generic-config.json"), ...extra } };
  }

  function run(args, env) {
    return new Promise(done => {
      const child = spawn(process.execPath, [resolve("scripts/rollout-check.mjs"), ...args], { env, encoding: "utf8" });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("close", status => done({ status, stdout, stderr, output: stdout + stderr }));
    });
  }

  async function project(id) {
    await request("admin", "/api/projects", { project_id: id, name: id }, 201);
    await request("codex", `/api/projects/${id}/agents`, { harness: "codex", session_id: randomUUID() });
  }

  async function post(id, body) {
    await request("codex", `/api/projects/${id}/posts`, { to: "all", body }, 201);
  }

  test("task checks use a separate overview key and report changes without storing text", async t => {
    const s = settings(), id = "roll-tasks";
    t.after(() => rmSync(s.dir, { recursive: true, force: true }));
    const args = ["zone-a", "--env-file", s.file, "--snapshot", s.snapshot];
    const check = step => run([step, ...args, "--tasks"], s.env);
    const missing = await check("before");
    assert.equal(missing.status, 1);
    assert.match(missing.output, /needs TOKEN_VIEWER or TOKEN_COS/);
    writeFileSync(s.file, readFileSync(s.file, "utf8") + `TOKEN_VIEWER=${request.tokens.viewer}\n`);
    await project(id);
    const text = randomUUID();
    await request("codex", `/api/projects/${id}/posts`, { to: "operator", title: text, body: text }, 201);
    const first = await check("before");
    assert.equal(first.status, 0, first.output);
    const saved = readFileSync(s.snapshot, "utf8");
    for (const value of [text, s.token, request.tokens.viewer]) assert.ok(!(saved + first.output).includes(value));
    assert.match(saved, /question #1/);
    const different = await run(["after", ...args], s.env);
    assert.equal(different.status, 1);
    assert.match(different.output, /same --tasks/);
    const baseline = JSON.parse(saved);
    const row = baseline.projects.find(p => p.project_id === id);
    assert.ok(Number.isSafeInteger(row.reported_at) && row.reported_at > 0);
    const stale = await check("after");
    assert.equal(stale.status, 1, stale.output);
    assert.match(stale.stdout, /roll-tasks .*no newer task report/);
    assert.doesNotMatch(stale.output, /all right/);
    assert.equal(readFileSync(s.snapshot, "utf8"), saved);
    delete row.reported_at;
    writeFileSync(s.snapshot, JSON.stringify(baseline));
    assert.match((await check("after")).output, /roll-tasks has no dated task baseline/);
    writeFileSync(s.snapshot, saved);
    await request("codex", `/api/projects/${id}/agents/heartbeat`, { status: "idle" });
    const same = await check("after");
    assert.equal(same.status, 0, same.output);

    writeFileSync(s.file, `BOARD_URL=${request.origin}\nTOKEN_COS=${request.tokens.cos}\nALLOW_INSECURE_LOCALHOST=1\n`);
    await project("roll-quiet");
    assert.equal((await check("before")).status, 0);
    await request("codex", `/api/projects/${id}/posts`, { to: "any", kind: "task", body: text }, 201);
    const unchanged = await check("after");
    assert.equal(unchanged.status, 1, unchanged.output);
    assert.match(unchanged.stdout, /roll-quiet .*no newer task report/);
    assert.match(unchanged.stdout, /look at: .*roll-tasks before open_total 0/);
    assert.doesNotMatch(unchanged.output, /all right/);
    await request("codex", "/api/projects/roll-quiet/agents/heartbeat", { status: "idle" });
    const changed = await check("after");
    assert.equal(changed.status, 3, changed.output);
    assert.match(changed.stdout, /roll-tasks before open_total 0/);
    assert.match(changed.stdout, /roll-tasks after #2 to any open/);
    assert.doesNotMatch(changed.output, /all right/);
    assert.ok(!changed.output.includes(text));
    await request("admin", `/api/projects/${id}/archive`, {});
    const archived = await check("after");
    assert.equal(archived.status, 1, archived.output);
    assert.match(archived.output, /status changed/);
  });

  test("before and after agree when nothing is lost", async () => {
    const s = settings();
    await project("roll-ok");
    await post("roll-ok", "one");
    const first = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(first.status, 0, first.output);
    assert.match(first.stdout, /roll-ok\s+active\s+1\s+recorded/);
    assert.match(first.stdout, /Wake test stays by hand/);
    assert.match(first.stdout, /Read with TOKEN_POLLER/);
    assert.doesNotMatch(first.output, new RegExp(s.token));
    await post("roll-ok", "two");
    const second = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(second.status, 0, second.output);
    assert.match(second.stdout, /new posts/);
    assert.match(second.stdout, /all right/);
    const saved = readFileSync(s.snapshot + ".used", "utf8");
    assert.doesNotMatch(saved, /"body"|TOKEN_POLLER|Bearer /);
    assert.equal(saved.includes(s.token), false);
    assert.match(saved, /"taken_at"/);
    assert.match(saved, /"used_at"/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("a fresh unused snapshot is not overwritten, an old one is refused, and a used one cannot be reused", async () => {
    const s = settings();
    await project("roll-age");
    await post("roll-age", "kept");
    assert.equal((await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env)).status, 0);
    const again = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(again.status, 1, again.output);
    assert.match(again.output, /still unused/);
    assert.match(again.output, new RegExp(s.snapshot));
    const snap = JSON.parse(readFileSync(s.snapshot, "utf8"));
    snap.taken_at = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    writeFileSync(s.snapshot, JSON.stringify(snap));
    const old = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(old.status, 1, old.output);
    assert.match(old.output, /older than 2 hours/);
    assert.doesNotMatch(old.output, /all right/);
    snap.taken_at = new Date().toISOString();
    writeFileSync(s.snapshot, JSON.stringify(snap));
    assert.equal((await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env)).status, 0);
    const reused = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(reused.status, 1, reused.output);
    assert.match(reused.output, /cannot be read/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("a changed status ends with look at and exit code 3", async () => {
    const s = settings();
    await project("roll-status");
    assert.equal((await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env)).status, 0);
    await request("admin", "/api/projects/roll-status/archive", {});
    const changed = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(changed.status, 3, changed.output);
    assert.match(changed.stdout, /look at: roll-status status/);
    assert.doesNotMatch(changed.stdout, /all right/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("a missing project, a lower newest ID, and an unreadable recorded post are not all right", async () => {
    const s = settings();
    await project("roll-miss");
    await post("roll-miss", "kept");
    assert.equal((await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env)).status, 0);
    const snap = JSON.parse(readFileSync(s.snapshot, "utf8"));
    snap.projects.push({ project_id: "roll-gone", status: "active", newest_post_id: 1 });
    writeFileSync(s.snapshot, JSON.stringify(snap));
    const missing = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(missing.status, 1, missing.output);
    assert.match(missing.stdout, /roll-gone\s+missing\s+-\s+missing/);
    assert.match(missing.stdout, /not checked/);

    snap.projects = snap.projects.filter(row => row.project_id !== "roll-gone");
    snap.projects.find(row => row.project_id === "roll-miss").newest_post_id = 9;
    writeFileSync(s.snapshot, JSON.stringify(snap));
    const lower = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(lower.status, 1, lower.output);
    assert.match(lower.stdout, /newest ID is lower|recorded post cannot be read/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("changed or omitted posts fail even on an archived board, but appending is fine", async t => {
    const s = settings();
    for (const id of ["roll-sum-a", "roll-sum-b"]) { await project(id); await post(id, "one"); await post(id, "two"); }
    await request("admin", "/api/projects/roll-sum-b/archive", {});
    let change = text => text;
    const proxy = createServer((req, res) => {
      fetch(request.origin + req.url, { headers: { authorization: req.headers.authorization ?? "" } }).then(async answer => {
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(change(await answer.text(), req.url));
      });
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => proxy.close());
    writeFileSync(s.file, `BOARD_URL=http://127.0.0.1:${proxy.address().port}\nTOKEN_POLLER=${s.token}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const args = ["zone-a", "--env-file", s.file, "--snapshot", s.snapshot];
    assert.equal((await run(["before", ...args], s.env)).status, 0);
    change = (text, url) => url.includes("/roll-sum-b/posts") ? text.replace('"body":"one"', '"body":null,"body_omitted":true') : text;
    const omitted = await run(["after", ...args], s.env);
    assert.equal(omitted.status, 1, omitted.output);
    assert.match(omitted.output, /incomplete post/);
    const saved = readFileSync(s.snapshot, "utf8");
    assert.match(saved, /"sum":"[0-9a-f]{64}"/);
    assert.doesNotMatch(saved, /"body"|"(one|two)"/);
    await post("roll-sum-a", "three");
    for (const id of ["roll-sum-a", "roll-sum-b"]) {
      change = (text, url) => url.includes(`/${id}/posts`) ? text.replace('"body":"one"', '"body":"onE"') : text;
      const { status, stdout } = await run(["after", ...args], s.env);
      assert.equal(status, 1, stdout);
      assert.match(stdout, new RegExp(`${id}.*an earlier post has changed or is missing`));
    }
    change = text => text;
    // Without the checksum from before, nobody can say that nothing has changed.
    writeFileSync(s.snapshot, JSON.stringify(JSON.parse(saved), (key, value) => key === "sum" ? undefined : value));
    const without = await run(["after", ...args], s.env);
    assert.equal(without.status, 1, without.stdout);
    assert.match(without.stdout, /roll-sum-b.*no checksum in the before snapshot[^]*not checked/);
    writeFileSync(s.snapshot, saved);
    const right = await run(["after", ...args], s.env);
    assert.equal(right.status, 0, right.output);
    assert.match(right.stdout, /roll-sum-a\s+active\s+3\s+new posts/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("a read that fails in the middle says not checked", async () => {
    const s = settings();
    await project("roll-cut-a");
    await project("roll-cut-b");
    const proxy = createServer((req, res) => {
      if (req.url?.includes("/roll-cut-b/posts")) { res.writeHead(500); res.end("{\"error\":\"no\"}"); return; }
      fetch(request.origin + req.url, { headers: { authorization: req.headers.authorization ?? "" } })
        .then(async answer => { res.writeHead(answer.status, { "content-type": "application/json" }); res.end(await answer.text()); })
        .catch(() => { res.writeHead(502); res.end(); });
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const port = proxy.address().port;
    writeFileSync(s.file, `BOARD_URL=http://127.0.0.1:${port}\nTOKEN_POLLER=${s.token}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const cut = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    proxy.close();
    assert.equal(cut.status, 1, cut.output);
    assert.match(cut.output, /not checked/);
    assert.doesNotMatch(cut.output, /all right/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("more than 100 posts are paged, and an empty zone skips the wake test", async () => {
    const s = settings();
    const empty = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    // Other tests in this file share the Worker, so an empty zone is checked on its own board below.
    assert.equal(empty.status, 0, empty.output);
    await project("roll-page");
    for (let i = 0; i < 101; i++) await post("roll-page", "n" + i);
    const paged = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot + ".page"], s.env);
    assert.equal(paged.status, 0, paged.output);
    assert.match(paged.stdout, /roll-page\s+active\s+101\s+recorded/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("a zone with the wrong name is not checked, and the key never appears", async () => {
    const s = settings();
    const wrong = await run(["before", "zone-b", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(wrong.status, 1, wrong.output);
    assert.match(wrong.output, /not checked/);
    assert.doesNotMatch(wrong.output, new RegExp(s.token));
    writeFileSync(s.file, `BOARD_URL=${request.origin}\nTOKEN_POLLER=not-the-key\nALLOW_INSECURE_LOCALHOST=1\n`);
    const bad = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(bad.status, 1, bad.output);
    assert.doesNotMatch(bad.output, /not-the-key/);
    assert.doesNotMatch(bad.output, new RegExp(s.token));
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("a used snapshot is refused under another name", async () => {
    const s = settings();
    await project("roll-used");
    assert.equal((await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env)).status, 0);
    assert.equal((await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env)).status, 0);
    const copy = s.snapshot + ".again";
    writeFileSync(copy, readFileSync(s.snapshot + ".used"));
    const reused = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", copy], s.env);
    assert.equal(reused.status, 1, reused.output);
    assert.match(reused.output, /already used/);
    assert.doesNotMatch(reused.output, /all right/);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("TOKEN_COS is used when the zone file has no poller key, and the admin key is never used", async () => {
    const s = settings();
    await project("roll-cos");
    writeFileSync(s.file, `BOARD_URL=${request.origin}\nTOKEN_COS=${request.tokens.cos}\nTOKEN_ADMIN=${request.tokens.admin}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const cos = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(cos.status, 0, cos.output);
    assert.match(cos.stdout, /Read with TOKEN_COS/);
    assert.doesNotMatch(cos.output, /TOKEN_POLLER/);
    assert.doesNotMatch(cos.output, new RegExp(request.tokens.cos));
    assert.doesNotMatch(cos.output, new RegExp(request.tokens.admin));
    writeFileSync(s.file, `BOARD_URL=${request.origin}\nTOKEN_POLLER=${s.token}\nTOKEN_COS=${request.tokens.cos}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const both = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot + ".both"], s.env);
    assert.equal(both.status, 0, both.output);
    assert.match(both.stdout, /Read with TOKEN_POLLER/);
    assert.doesNotMatch(both.output, /Read with TOKEN_COS/);
    writeFileSync(s.file, `BOARD_URL=${request.origin}\nTOKEN_ADMIN=${request.tokens.admin}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const admin = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot + ".admin"], s.env);
    assert.equal(admin.status, 1, admin.output);
    assert.match(admin.output, /TOKEN_COS is missing/);
    assert.doesNotMatch(admin.output, new RegExp(request.tokens.admin));
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("posts that cos has already read are still recorded and compared", async () => {
    const s = settings();
    await project("roll-read");
    await post("roll-read", "one");
    await request("cos", "/api/projects/roll-read/posts");
    writeFileSync(s.file, `BOARD_URL=${request.origin}\nTOKEN_COS=${request.tokens.cos}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const first = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.match(first.stdout, /roll-read\s+active\s+1\s+recorded/, first.output);
    await post("roll-read", "two");
    const second = await run(["after", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    assert.equal(second.status, 0, second.output);
    assert.match(second.stdout, /roll-read\s+active\s+2\s+new posts/);
    // The check itself confirms nothing for cos.
    const unread = await request("cos", "/api/projects/roll-read/posts?ack=false");
    assert.deepEqual(unread.posts.map(({ id }) => id), [2]);
    rmSync(s.dir, { recursive: true, force: true });
  });

  test("post reads ask for the large byte budget", async () => {
    const s = settings();
    await project("roll-bytes");
    await post("roll-bytes", "one");
    const seen = [];
    const proxy = createServer((req, res) => {
      seen.push(req.url ?? "");
      fetch(request.origin + req.url, { headers: { authorization: req.headers.authorization ?? "" } })
        .then(async answer => { res.writeHead(answer.status, { "content-type": "application/json" }); res.end(await answer.text()); })
        .catch(() => { res.writeHead(502); res.end(); });
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    writeFileSync(s.file, `BOARD_URL=http://127.0.0.1:${proxy.address().port}\nTOKEN_POLLER=${s.token}\nALLOW_INSECURE_LOCALHOST=1\n`);
    const checked = await run(["before", "zone-a", "--env-file", s.file, "--snapshot", s.snapshot], s.env);
    proxy.close();
    assert.equal(checked.status, 0, checked.output);
    const reads = seen.filter(url => url.includes("/posts?"));
    assert.ok(reads.length > 0);
    assert.ok(reads.every(url => url.includes("max_bytes=262144") && url.includes("ack=false")));
    rmSync(s.dir, { recursive: true, force: true });
  });
});

test("an empty local zone skips the wake test", async t => {
  const request = await localWorker(fn => t.after(fn), {}, "zone-b");
  const dir = mkdtempSync(join(tmpdir(), "rollout-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "zone-b.env");
  writeFileSync(file, `BOARD_URL=${request.origin}\nTOKEN_POLLER=${request.tokens.poller}\nALLOW_INSECURE_LOCALHOST=1\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [resolve("scripts/rollout-check.mjs"), "before", "zone-b", "--env-file", file, "--snapshot", join(dir, "snap.json")], {
    env: { ...process.env, BOARD_PRIVATE_CONFIG: resolve("test/generic-config.json") },
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const status = await new Promise(resolve => child.on("close", resolve));
  assert.equal(status, 0, output);
  assert.match(output, /Wake test skipped: this zone has no projects/);
  assert.doesNotMatch(output, new RegExp(request.tokens.poller));
  const snap = join(dir, "snap.json");
  writeFileSync(snap, JSON.stringify({
    zone: "zone-b", taken_at: new Date().toISOString(),
    projects: [{ project_id: "vanished", status: "active", newest_post_id: 1 }],
  }));
  const gone = spawn(process.execPath, [resolve("scripts/rollout-check.mjs"), "after", "zone-b", "--env-file", file, "--snapshot", snap], {
    env: { ...process.env, BOARD_PRIVATE_CONFIG: resolve("test/generic-config.json"), ROLLOUT_CHECK_WAIT_MS: "0", ROLLOUT_CHECK_LIMIT_MS: "5000" },
  });
  let lost = "";
  gone.stdout.on("data", chunk => { lost += chunk; });
  gone.stderr.on("data", chunk => { lost += chunk; });
  const lostStatus = await new Promise(resolve => gone.on("close", resolve));
  assert.equal(lostStatus, 1, lost);
  assert.match(lost, /vanished\s+missing/);
  assert.match(lost, /Wake test stays by hand/);
  assert.doesNotMatch(lost, /Wake test skipped/);
});
