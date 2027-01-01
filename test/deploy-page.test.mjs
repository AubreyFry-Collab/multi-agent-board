import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { main } from "../scripts/deploy-page.mjs";

const SCRIPT = resolve("scripts/deploy-page.mjs");
const BEFORE = "11111111-1111-4111-8111-111111111111";
const AFTER = "22222222-2222-4222-8222-222222222222";
const KEY = "stand-in-token-value-not-real";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ACCESS = "https://team.cloudflareaccess.com/cdn-cgi/access/login/page";
const RAW = "RAW-WRANGLER-OUTPUT-MARKER";

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const ROUTES = [
  'name = "example-page"', 'main = "worker.ts"', "workers_dev = false", "preview_urls = false",
  'routes = [{ pattern = "page.example.com", custom_domain = true }]', "", "[vars]", "ZONES = '''[",
  '  { "id": "zone-a", "name": "Work", "owner": "Alex", "url": "https://board-a.example" },',
  '  { "id": "zone-b", "name": "Home", "owner": "Sam", "url": "https://board-b.example" }', "]'''", "",
].join("\n");
const WORKERS_DEV = [
  'name = "example-page"', 'main = "worker.ts"', "workers_dev = true", "preview_urls = false", "", "[vars]", "ZONES = '''[",
  '  { "id": "zone-a", "name": "Work", "owner": "Alex", "url": "https://board-a.example" }', "]'''", "",
].join("\n");
const SECRETS_ROUTES = ["TOKEN_VIEWER_ZONE_A", "TOKEN_VIEWER_ZONE_B", "USERS"];
const SECRETS_DEV = ["TOKEN_VIEWER_ZONE_A", "USERS"];

function checkout(settings = ROUTES) {
  const root = mkdtempSync(join(tmpdir(), "deploy-page-test-"));
  const origin = join(root, "origin.git"), work = join(root, "work");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  mkdirSync(join(work, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(work, "page.toml"), settings);
  writeFileSync(join(work, "README"), "one\n");
  writeFileSync(join(work, ".gitignore"), "node_modules/\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "merged");
  git(work, "push", "-q", "origin", "HEAD:main");
  const merged = git(work, "rev-parse", "HEAD");
  git(work, "switch", "-q", "-c", "side");
  writeFileSync(join(work, "README"), "two\n");
  git(work, "commit", "-q", "-am", "not merged");
  const unmerged = git(work, "rev-parse", "HEAD");
  git(work, "switch", "-q", "--detach", merged);
  git(work, "fetch", "-q", "origin");
  return { work, merged, unmerged };
}

function fakeWrangler(work, scenario) {
  const file = join(work, "..", "scenario.json"), calls = join(work, "..", "calls.jsonl");
  writeFileSync(file, JSON.stringify(scenario));
  rmSync(calls, { force: true });
  mkdirSync(join(work, "node_modules/.bin"), { recursive: true });
  const bin = join(work, "node_modules/.bin/wrangler");
  const source = [
    "#!/usr/bin/env node",
    'const fs = require("fs");',
    "const s = JSON.parse(fs.readFileSync(" + JSON.stringify(file) + ', "utf8"));',
    "const args = process.argv.slice(2);",
    "const calls = " + JSON.stringify(calls) + ";",
    'const before = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "";',
    'const deployed = before.split("\\n").filter(Boolean).map(l => JSON.parse(l)).some(c => c.args[0] === "deploy" && !c.args.includes("--dry-run"));',
    "fs.appendFileSync(calls, JSON.stringify({ args, logs: process.env.WRANGLER_WRITE_LOGS, tokenInArgs: args.some(a => a.includes(" + JSON.stringify(KEY) + ')) }) + "\\n");',
    'const reply = r => { if (r && r.stdout !== undefined) process.stdout.write(r.stdout); if (r && r.stderr) process.stderr.write(r.stderr); process.exit(r && r.exit || 0); };',
    'if (args[0] === "deployments") return reply(deployed ? (s.statusAfter ?? s.status) : s.status);',
    'if (args[0] === "secret") return reply(deployed ? (s.secretsAfter ?? s.secrets) : s.secrets);',
    'if (args[0] === "deploy" && args.includes("--dry-run")) return reply(s.dry ?? { stdout: "dry run ok\\n" });',
    'if (args[0] === "deploy") return reply(s.deploy ?? { stdout: "deployed\\n" });',
    "process.exit(3);",
    "",
  ].join("\n");
  writeFileSync(bin, source);
  chmodSync(bin, 0o755);
  return () => existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
}

const status = id => ({ stdout: JSON.stringify({ id: "d", versions: [{ version_id: id, percentage: 100 }] }) });
const secrets = names => ({ stdout: JSON.stringify(names.map(name => ({ name, type: "secret_text" }))) });
const reply = (statusCode, location) => ({
  status: statusCode, headers: { get: name => (name.toLowerCase() === "location" ? location ?? null : null) },
  body: { cancel: async () => {} }, json: async () => ({}),
});

function fakeFetch(answers, seen = []) {
  return async (url, init = {}) => {
    seen.push({ url, auth: Boolean(init.headers?.authorization), redirect: init.redirect });
    if (url.includes("/workers/subdomain")) {
      assert.equal(init.headers.authorization, "Bearer " + KEY);
      return { status: 200, headers: { get: () => null }, json: async () => ({ success: true, result: { subdomain: "example-sub" } }) };
    }
    assert.equal(init.redirect, "manual");
    assert.ok(!init.headers?.authorization, "no key goes to a public address");
    for (const [match, answer] of answers) {
      if (typeof match === "string" ? url.startsWith(match) : match.test(url)) {
        if (answer === "unreachable") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
        if (answer === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
        // The stand-in sign-in names the address it protects, as Cloudflare Access does.
        return reply(answer[0], answer[1] === ACCESS ? ACCESS.slice(0, -"/page".length) + "/" + new URL(url).hostname : answer[1]);
      }
    }
    throw new Error("unexpected url " + url);
  };
}

const signIn = [302, ACCESS];
const off = [404];
const routesAnswers = () => [["https://page.example.com/", signIn], ["https://page.example.com/data", signIn], [/workers\.dev/, off]];

async function runScript(work, args, { fetch, env = {} } = {}) {
  const lines = [];
  const code = await main(args, {
    cwd: work, stdout: line => lines.push(line), fetch: fetch ?? fakeFetch([]),
    env: { ...process.env, CLOUDFLARE_API_TOKEN: KEY, CLOUDFLARE_ACCOUNT_ID: ACCOUNT, ...env },
    now: () => new Date("2026-01-02T03:04:05Z"),
  });
  const text = lines.join("\n");
  assert.ok(!text.includes(KEY), "the key is never printed");
  assert.ok(!text.includes(RAW), "raw Wrangler output is never printed");
  return { code, lines, text };
}

const base = (c, more = []) => ["--config", "page.toml", "--commit", c.merged, "--expect-version", BEFORE, ...more];
const realDeploys = calls => calls().filter(x => x.args[0] === "deploy" && !x.args.includes("--dry-run")).length;

function privateLog(text) {
  const m = /saved in (\S+), which only you can read/.exec(text);
  assert.ok(m, "names the log file: " + text);
  assert.equal(statSync(m[1]).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(m[1])).mode & 0o777, 0o700);
  return readFileSync(m[1], "utf8");
}

test("look only: checks everything, deploys nothing, prints four lines", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.lines.length, 4);
  assert.equal(r.lines[1], "when: 2026-01-02T03:04:05Z");
  assert.equal(r.lines[2], "before: " + BEFORE);
  assert.equal(realDeploys(calls), 0);
  assert.ok(calls().some(x => x.args.includes("--dry-run")));
  assert.ok(calls().every(x => x.logs === "false" && !x.tokenInArgs));
});

test("deploy: runs once, checks afterwards, prints four lines", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.lines.length, 4);
  assert.equal(r.lines[3], "after: " + AFTER + " (first 8 characters: 22222222)");
  assert.equal(realDeploys(calls), 1);
  assert.ok(calls().every(x => !x.tokenInArgs));
});

test("way back: the same command with the older commit, rehearsed old, new, old", async () => {
  const c = checkout();
  // old -> new -> old. Each deploy starts from the version the one before it left running.
  const steps = [[BEFORE, AFTER], [AFTER, BEFORE]];
  for (const [from, to] of steps) {
    const calls = fakeWrangler(c.work, { status: status(from), statusAfter: status(to), secrets: secrets(SECRETS_ROUTES) });
    const args = ["--config", "page.toml", "--commit", c.merged, "--expect-version", from];
    const look = await runScript(c.work, args, { fetch: fakeFetch(routesAnswers()) });
    assert.equal(look.code, 0, look.text);
    assert.equal(realDeploys(calls), 0);
    const go = await runScript(c.work, [...args, "--deploy"], { fetch: fakeFetch(routesAnswers()) });
    assert.equal(go.code, 0, go.text);
    assert.equal(go.lines[2], "before: " + from);
    assert.match(go.lines[3], new RegExp("^after: " + to));
    assert.equal(realDeploys(calls), 1);
  }
});

test("missing --commit stops", async () => {
  const c = checkout();
  const r = await runScript(c.work, ["--config", "page.toml", "--expect-version", BEFORE]);
  assert.equal(r.code, 1);
  assert.equal(r.lines.length, 1);
  assert.match(r.text, /--commit is missing/);
});

test("a commit that isn't on origin/main stops", async () => {
  const c = checkout();
  git(c.work, "switch", "-q", "--detach", c.unmerged);
  const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, ["--config", "page.toml", "--commit", c.unmerged, "--expect-version", BEFORE, "--deploy"]);
  assert.equal(r.code, 1);
  assert.match(r.text, /isn't on origin\/main/);
  assert.equal(calls().length, 0);
});

test("a dirty checkout stops and changes nothing", async () => {
  const c = checkout();
  writeFileSync(join(c.work, "extra.txt"), "x");
  const r = await runScript(c.work, base(c, ["--deploy"]));
  assert.equal(r.code, 1);
  assert.match(r.text, /changed or untracked/);
  assert.ok(existsSync(join(c.work, "extra.txt")));
});

test("HEAD at another commit stops", async () => {
  const c = checkout();
  git(c.work, "switch", "-q", "--detach", c.unmerged);
  const r = await runScript(c.work, base(c));
  assert.equal(r.code, 1);
  assert.match(r.text, /not at/);
});

test("a different live version stops before any deploy", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(AFTER), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 1);
  assert.match(r.text, /runs now is/);
  assert.equal(calls().filter(x => x.args[0] === "deploy").length, 0);
});

test("a missing or unexpected secret name stops", async () => {
  for (const names of [["TOKEN_VIEWER_ZONE_A", "USERS"], [...SECRETS_ROUTES, "SOMETHING_ELSE"]]) {
    const c = checkout();
    const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(names) });
    const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(routesAnswers()) });
    assert.equal(r.code, 1);
    assert.match(r.text, /names of the secrets/);
    assert.equal(realDeploys(calls), 0);
  }
});

test("Wrangler says nothing: stops, saves a private log", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: { stdout: "" }, secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c));
  assert.equal(r.code, 1);
  assert.equal(r.lines.length, 1);
  privateLog(r.text);
});

test("Wrangler says something half: stops, saves a private log", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: { stdout: '{"versions": [{"version_id": "1111' }, secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c));
  assert.equal(r.code, 1);
  privateLog(r.text);
});

test("Wrangler fails: the log is 0600 and the raw output isn't printed", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES), dry: { stdout: RAW, stderr: RAW, exit: 1 } });
  const r = await runScript(c.work, base(c));
  assert.equal(r.code, 1);
  assert.ok(privateLog(r.text).includes(RAW));
});

test("deploy fails: no second try, way back named, private log", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES), deploy: { stdout: RAW, exit: 1 } });
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 1);
  assert.match(r.text, /Don't deploy again/);
  assert.match(r.text, /at most once/);
  privateLog(r.text);
  assert.equal(realDeploys(calls), 1);
});

test("the version doesn't change after the deploy: stops with the way back", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 1);
  assert.match(r.text, /still/);
  assert.match(r.text, /older merged commit/);
  assert.match(r.text, /nobody deploys/);
});

test("an address that answers with a page (200) stops", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch([["https://page.example.com/data", [200]], ...routesAnswers()]) });
  assert.equal(r.code, 1);
  assert.match(r.text, /answers with a page/);
  assert.equal(realDeploys(calls), 0);
});

test("an address that answers with a page after the deploy stops and names the way back", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_ROUTES) });
  let pageHits = 0;
  const fetch = async (url) => {
    if (url.includes("/workers/subdomain")) return { status: 200, headers: { get: () => null }, json: async () => ({ success: true, result: { subdomain: "example-sub" } }) };
    if (url.startsWith("https://page.example.com")) { pageHits++; return pageHits > 2 ? reply(200) : reply(302, ACCESS.slice(0, -"/page".length) + "/page.example.com"); }
    return reply(404);
  };
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch });
  assert.equal(r.code, 1);
  assert.match(r.text, /answers with a page/);
  assert.match(r.text, /at most once/);
});

test("workers.dev only: the workers.dev address leads to the sign-in, passes", async () => {
  const c = checkout(WORKERS_DEV);
  fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_DEV) });
  const answers = [["https://example-page.example-sub.workers.dev/", signIn], ["https://example-page.example-sub.workers.dev/data", signIn], [/workers\.dev/, off]];
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(answers) });
  assert.equal(r.code, 0, r.text);
});

test("routes with workers.dev off: the route leads to the sign-in, workers.dev is off, passes", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 0, r.text);
});

test("no address leads to the sign-in: stops", async () => {
  const c = checkout(WORKERS_DEV);
  fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_DEV) });
  const r = await runScript(c.work, base(c), { fetch: fakeFetch([[/workers\.dev/, off]]) });
  assert.equal(r.code, 1);
  assert.match(r.text, /sign-in/);
});

test("check only without a key checks the addresses from the settings file", async () => {
  const c = checkout();
  const seen = [];
  const r = await runScript(c.work, base(c, ["--check-only"]), {
    fetch: fakeFetch([["https://page.example.com/", signIn], ["https://page.example.com/data", signIn]], seen),
    env: { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" },
  });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.lines.length, 4);
  assert.ok(seen.every(s => !s.url.includes("api.cloudflare.com") && !s.auth));
  assert.ok(!existsSync(join(c.work, "..", "calls.jsonl")));
});

test("check only without a key and without routes stops instead of saying all right", async () => {
  const c = checkout(WORKERS_DEV);
  const r = await runScript(c.work, base(c, ["--check-only"]), { env: { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" } });
  assert.equal(r.code, 1);
  assert.match(r.text, /workers\.dev address isn't known/);
});

test("the command line runs as a program and refuses --host", async () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--host", "page.example.com"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /unknown option/);
});

// ---------- review round: the way back, strict address checks and the guide ----------

const BACK = "33333333-3333-4333-8333-333333333333";
const DEV = "https://example-page.example-sub.workers.dev";
const login = host => "https://team.cloudflareaccess.com/cdn-cgi/access/login/" + host;

// Answers that depend on whether the stand-in deploy already ran.
function phasedFetch(work, beforeAnswers, afterAnswers) {
  const calls = join(work, "..", "calls.jsonl");
  const deployed = () => existsSync(calls) && readFileSync(calls, "utf8").split("\n").filter(Boolean)
    .map(l => JSON.parse(l)).some(c => c.args[0] === "deploy" && !c.args.includes("--dry-run"));
  return async (url, init) => (deployed() ? fakeFetch(afterAnswers) : fakeFetch(beforeAnswers))(url, init);
}

const devSignIn = [[DEV + "/", signIn], [DEV + "/data", signIn], [/workers\.dev/, off]];

for (const [name, settings, secretNames, beforeAnswers, broken] of [
  ["workers.dev answers with a page (200)", WORKERS_DEV, SECRETS_DEV, [[/workers\.dev/, [200]]], /workers\.dev\/ answered 200/],
  ["the page address answers 500", ROUTES, SECRETS_ROUTES, [["https://page.example.com/", [500]], ["https://page.example.com/data", [500]], [/workers\.dev/, off]], /page\.example\.com\/ answered 500/],
]) {
  test("--back works when " + name + " after a bad deploy", async () => {
    const c = checkout(settings);
    const calls = fakeWrangler(c.work, { status: status(AFTER), statusAfter: status(BACK), secrets: secrets(secretNames) });
    const fetch = phasedFetch(c.work, beforeAnswers, settings === ROUTES ? routesAnswers() : devSignIn);
    const plain = await runScript(c.work, base(c, ["--deploy"]), { fetch });
    assert.equal(plain.code, 1, "without --back the broken page stops: " + plain.text);
    assert.equal(realDeploys(calls), 0);
    const look = await runScript(c.work, base(c), { fetch });
    assert.equal(look.code, 1);
    const args = ["--config", "page.toml", "--commit", c.merged, "--expect-version", AFTER, "--back"];
    const r = await runScript(c.work, args, { fetch });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.lines.length, 4);
    assert.match(r.lines[0], /went back to/);
    assert.match(r.lines[0], broken);
    assert.doesNotMatch(r.lines[0], /Stopped|change nothing|ask the owner|Don't treat this as checked/i);
    assert.equal(r.lines[2], "before: " + AFTER);
    assert.match(r.lines[3], new RegExp("^after: " + BACK));
    assert.equal(realDeploys(calls), 1);
  });
}

test("--back works when the name of a secret is missing, and still needs it afterwards", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(AFTER), statusAfter: status(BACK), secrets: secrets(["TOKEN_VIEWER_ZONE_A", "USERS"]) , secretsAfter: secrets(SECRETS_ROUTES) });
  const args = ["--config", "page.toml", "--commit", c.merged, "--expect-version", AFTER];
  const plain = await runScript(c.work, [...args, "--deploy"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(plain.code, 1);
  assert.equal(realDeploys(calls), 0);
  const r = await runScript(c.work, [...args, "--back"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 0, r.text);
  assert.match(r.lines[0], /names of the secrets/);
  assert.equal(realDeploys(calls), 1);

  const d = checkout();
  const calls2 = fakeWrangler(d.work, { status: status(AFTER), statusAfter: status(BACK), secrets: secrets(["TOKEN_VIEWER_ZONE_A", "USERS"]) });
  const bad = await runScript(d.work, ["--config", "page.toml", "--commit", d.merged, "--expect-version", AFTER, "--back"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(bad.code, 1, "still missing afterwards: " + bad.text);
  assert.match(bad.text, /after the deploy, the names of the secrets/);
  assert.match(bad.text, /already the way back/);
  assert.match(bad.text, new RegExp("version that runs now is " + BACK));
  assert.equal(realDeploys(calls2), 1);
});

test("--back still checks the commit, the clean checkout, the live version and the dry run strictly", async () => {
  const c = checkout();
  let calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  let r = await runScript(c.work, ["--config", "page.toml", "--commit", c.merged, "--expect-version", AFTER, "--back"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 1);
  assert.match(r.text, /runs now is/);
  writeFileSync(join(c.work, "extra.txt"), "x");
  r = await runScript(c.work, base(c, ["--back"]), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 1);
  assert.match(r.text, /changed or untracked/);
  rmSync(join(c.work, "extra.txt"));
  calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES), dry: { stdout: RAW, exit: 1 } });
  r = await runScript(c.work, base(c, ["--back"]), { fetch: fakeFetch([[/./], ]) });
  assert.equal(r.code, 1);
  assert.match(r.text, /dry run/);
  assert.equal(calls().filter(x => x.args[0] === "deploy").length, 1);
  git(c.work, "switch", "-q", "--detach", c.unmerged);
  r = await runScript(c.work, ["--config", "page.toml", "--commit", c.unmerged, "--expect-version", BEFORE, "--back"]);
  assert.equal(r.code, 1);
  assert.match(r.text, /isn't on origin\/main/);
  r = await runScript(c.work, base(c, ["--back", "--deploy"]));
  assert.equal(r.code, 1);
  assert.match(r.text, /can't be used together/);
});

test("a stop after the deploy names the version that runs now and the ready way-back command", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_ROUTES) });
  let hits = 0;
  const fetch = async (url, init) => {
    if (url.startsWith("https://page.example.com")) { hits++; if (hits > 2) return reply(200); }
    return fakeFetch(routesAnswers())(url, init);
  };
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch });
  assert.equal(r.code, 1);
  assert.match(r.text, new RegExp("The version that runs now is " + AFTER));
  assert.ok(r.text.includes("node '" + SCRIPT + "' --config 'page.toml' --commit <older merged commit> --expect-version " + AFTER + " --back"), r.text);
  assert.match(r.text, /Keep the merge freeze/);
});

test("a blank or unreadable status or secret list after the deploy gives real stop instructions", async () => {
  for (const scenario of [
    { statusAfter: { stdout: "" } },
    { statusAfter: { stdout: '{"versions": [' } },
    { statusAfter: status(AFTER), secretsAfter: { stdout: "" } },
    { statusAfter: status(AFTER), secretsAfter: { stdout: "not json" } },
  ]) {
    const c = checkout();
    const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES), ...scenario });
    const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch(routesAnswers()) });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.text, /way back below/);
    assert.match(r.text, /Keep the merge freeze/);
    assert.match(r.text, /find out .*what ran/);
    assert.match(r.text, /Don't deploy again/);
    if (scenario.secretsAfter) assert.match(r.text, new RegExp("The version that runs now is " + AFTER + "\\."));
    else assert.match(r.text, /version that runs now isn't known/);
    privateLog(r.text);
    assert.equal(realDeploys(calls), 1);
  }
});

test("--check-only labels the supplied version, and says not checked without a key", async () => {
  const c = checkout();
  const withKey = await runScript(c.work, ["--config", "page.toml", "--commit", c.merged, "--expect-version", "99999999-9999-4999-8999-999999999999", "--check-only"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(withKey.code, 0, withKey.text);
  assert.match(withKey.lines[0], /^what: checked only the addresses/);
  assert.equal(withKey.lines[2], "before: 99999999-9999-4999-8999-999999999999 (supplied, not checked: --check-only doesn't read which version runs)");
  const noKey = await runScript(c.work, base(c, ["--check-only"]), {
    fetch: fakeFetch([["https://page.example.com/", signIn], ["https://page.example.com/data", signIn]]),
    env: { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" },
  });
  assert.equal(noKey.code, 0, noKey.text);
  assert.equal(noKey.lines[2], "before: not checked, no key");
  assert.equal(noKey.lines[3], "after: not checked, no key (nothing was deployed)");
  assert.ok(!noKey.text.includes(BEFORE));
});

test("a single route = \"...\" is read, also next to workers_dev = true", async () => {
  const single = ROUTES.replace('routes = [{ pattern = "page.example.com", custom_domain = true }]', 'route = "page.example.com/*"\nworkers_dev = true').replace("workers_dev = false\n", "");
  const c = checkout(single);
  fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const seen = [];
  const both = [[DEV + "/", signIn], [DEV + "/data", signIn], ...routesAnswers()];
  const r = await runScript(c.work, base(c), { fetch: fakeFetch(both, seen) });
  assert.equal(r.code, 0, r.text);
  assert.ok(seen.some(s => s.url === "https://page.example.com/"), "the route's address is checked");
  const bad = checkout(single.replace('route = "page.example.com/*"', "route = 7"));
  fakeWrangler(bad.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const s = await runScript(bad.work, base(bad), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(s.code, 1);
  assert.match(s.text, /route in the settings file can't be read/);
  const open = checkout(single.replace('"page.example.com/*"', '"*.example.com/*"'));
  fakeWrangler(open.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const t = await runScript(open.work, base(open), { fetch: fakeFetch(routesAnswers()) });
  assert.equal(t.code, 1);
  assert.match(t.text, /isn't one plain host name/);
});

test("a ZONES string that never ends stops clearly", async () => {
  const c = checkout(ROUTES.replace("]'''\n", "]\n"));
  const r = await runScript(c.work, base(c));
  assert.equal(r.code, 1);
  assert.match(r.text, /never ends/);
});

test("git and the page tests don't get the Cloudflare key, and Wrangler does", async () => {
  const c = checkout();
  mkdirSync(join(c.work, "test"), { recursive: true });
  const marker = join(c.work, "..", "page-test-env.txt");
  writeFileSync(join(c.work, "test/page.test.mjs"), "import { writeFileSync } from 'node:fs';\nwriteFileSync(" + JSON.stringify(marker) + ", String(process.env.CLOUDFLARE_API_TOKEN ?? '') + '|' + String(process.env.CLOUDFLARE_ACCOUNT_ID ?? ''));\n");
  git(c.work, "add", "-f", "test/page.test.mjs");
  git(c.work, "commit", "-q", "-m", "page test");
  git(c.work, "push", "-q", "origin", "HEAD:main");
  const merged = git(c.work, "rev-parse", "HEAD");
  const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const gitKeys = [];
  const wranglerKeys = [];
  const pageTestKeys = [];
  const run = (command, args, options) => {
    if (args.includes("test/page.test.mjs")) pageTestKeys.push(String(options.env.CLOUDFLARE_API_TOKEN ?? "") + "|" + String(options.env.CLOUDFLARE_ACCOUNT_ID ?? ""));
    if (command === "git") gitKeys.push(Boolean(options.env.CLOUDFLARE_API_TOKEN || options.env.CLOUDFLARE_ACCOUNT_ID));
    if (String(command).includes("wrangler")) wranglerKeys.push(options.env.CLOUDFLARE_API_TOKEN === KEY);
    return spawnSync(command, args, { ...options, encoding: "utf8" });
  };
  const lines = [];
  const code = await main(["--config", "page.toml", "--commit", merged, "--expect-version", BEFORE], {
    cwd: c.work, stdout: l => lines.push(l), fetch: fakeFetch(routesAnswers()), run,
    env: { ...process.env, CLOUDFLARE_API_TOKEN: KEY, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.deepEqual(pageTestKeys, ["|"], "the page tests ran once, without the key");
  if (existsSync(marker)) assert.equal(readFileSync(marker, "utf8"), "|");
  assert.ok(gitKeys.length > 0 && gitKeys.every(k => !k));
  assert.ok(wranglerKeys.length > 0 && wranglerKeys.every(Boolean));
  assert.ok(calls().length > 0);
});

test("a sign-in for another address doesn't count", async () => {
  const c = checkout();
  const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch([["https://page.example.com/", [302, login("other.example.com")]], ["https://page.example.com/data", signIn], [/workers\.dev/, off]]) });
  assert.equal(r.code, 1);
  assert.match(r.text, /not the sign-in of this address/);
  assert.equal(realDeploys(calls), 0);
  const same = checkout();
  fakeWrangler(same.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const ok = await runScript(same.work, base(same), { fetch: fakeFetch([["https://page.example.com/", [302, "/cdn-cgi/access/login?kid=x"]], ["https://page.example.com/data", signIn], [/workers\.dev/, off]]) });
  assert.equal(ok.code, 0, "a sign-in on the address itself counts: " + ok.text);
});

for (const [name, answer] of [["no reply", "unreachable"], ["a timeout", "timeout"], ["HTTP 503", [503]]]) {
  test(name + " from an address that is switched off stops before the deploy, with zero deploys", async () => {
    const c = checkout();
    const calls = fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
    const r = await runScript(c.work, base(c, ["--deploy"]), { fetch: fakeFetch([["https://page.example.com/", signIn], ["https://page.example.com/data", signIn], [/workers\.dev/, answer]]) });
    assert.equal(r.code, 1, r.text);
    assert.equal(realDeploys(calls), 0);
  });

  test(name + " from an address that is switched off stops after the deploy, with no second deploy", async () => {
    const c = checkout();
    const calls = fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_ROUTES) });
    const fetch = phasedFetch(c.work, routesAnswers(), [["https://page.example.com/", signIn], ["https://page.example.com/data", signIn], [/workers\.dev/, answer]]);
    const r = await runScript(c.work, base(c, ["--deploy"]), { fetch });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /after the deploy/);
    assert.match(r.text, new RegExp("The version that runs now is " + AFTER));
    assert.equal(realDeploys(calls), 1);
  });
}

test("the dry run folder in the temporary folder is removed", async () => {
  const c = checkout();
  fakeWrangler(c.work, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
  const seen = [];
  const run = (command, args, options) => {
    const at = args.indexOf("--outdir");
    if (at >= 0) seen.push(args[at + 1]);
    return spawnSync(command, args, { ...options, encoding: "utf8" });
  };
  const lines = [];
  const code = await main(base(c), { cwd: c.work, stdout: l => lines.push(l), fetch: fakeFetch(routesAnswers()), run, env: { ...process.env, CLOUDFLARE_API_TOKEN: KEY, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } });
  assert.equal(code, 0, lines.join("\n"));
  assert.equal(seen.length, 1);
  assert.ok(!existsSync(seen[0]), "dry run folder removed");
});

const CUSTOM_CONFIG = "page it's $draft.toml";
test("way back rehearsal: two distinct merged checkouts, the reviewed script by absolute path from the older one", async () => {
  const root = mkdtempSync(join(tmpdir(), "deploy-page-back-"));
  const origin = join(root, "origin.git");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  const settings = ROUTES.replace('main = "worker.ts"', 'main = "page/worker.ts"');
  const make = (dir, label) => {
    git(root, "clone", "-q", origin, dir);
    mkdirSync(join(dir, "page"), { recursive: true });
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    writeFileSync(join(dir, "page.toml"), settings);
    writeFileSync(join(dir, CUSTOM_CONFIG), settings);
    writeFileSync(join(dir, "page/worker.ts"), "// " + label + "\n");
  };
  const older = join(root, "older"), newer = join(root, "newer");
  make(older, "old");
  git(older, "add", ".");
  git(older, "commit", "-q", "-m", "older page");
  git(older, "push", "-q", "origin", "HEAD:main");
  const W = git(older, "rev-parse", "HEAD");
  make(newer, "new");
  git(newer, "pull", "-q", "origin", "main");
  writeFileSync(join(newer, "page/worker.ts"), "// new\n");
  git(newer, "commit", "-q", "-am", "newer page");
  git(newer, "push", "-q", "origin", "HEAD:main");
  const L = git(newer, "rev-parse", "HEAD");
  git(older, "fetch", "-q", "origin");
  assert.notEqual(W, L);
  assert.ok(isAbsolute(SCRIPT));

  // The stand-in records which checkout's worker each deploy would put live.
  const deployedFrom = [];
  const record = dir => {
    const calls = fakeWrangler(dir, { status: status(BEFORE), secrets: secrets(SECRETS_ROUTES) });
    return calls;
  };
  // Rehearse both directions before the forward deploy: look only, dry run included, in each checkout.
  for (const [dir, commit] of [[older, W], [newer, L], [older, W]]) {
    const calls = record(dir);
    const r = await runScript(dir, ["--config", "page.toml", "--commit", commit, "--expect-version", BEFORE], { fetch: fakeFetch(routesAnswers()) });
    assert.equal(r.code, 0, r.text);
    assert.equal(realDeploys(calls), 0);
    assert.ok(calls().some(x => x.args.includes("--dry-run")));
  }

  // Forward deploy from the newer checkout.
  let calls = fakeWrangler(newer, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_ROUTES) });
  const forward = await runScript(newer, ["--config", "page.toml", "--commit", L, "--expect-version", BEFORE, "--deploy"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(forward.code, 0, forward.text);
  deployedFrom.push(readFileSync(join(newer, "page/worker.ts"), "utf8"));

  // A settings file from the newer checkout, used while standing in the older one, stops.
  calls = fakeWrangler(older, { status: status(AFTER), statusAfter: status(BACK), secrets: secrets(SECRETS_ROUTES) });
  const wrong = await runScript(older, ["--config", join(newer, "page.toml"), "--commit", W, "--expect-version", AFTER, "--back"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(wrong.code, 1, wrong.text);
  assert.match(wrong.text, /belongs to another checkout/);
  assert.equal(realDeploys(calls), 0);

  // The way back: the reviewed script by absolute path, standing in the older checkout.
  const started = spawnSync(process.execPath, [SCRIPT, "--commit", W], { cwd: older, encoding: "utf8" });
  assert.equal(started.status, 1);
  assert.match(started.stdout, /--expect-version is missing/);
  const back = await runScript(older, ["--config", "page.toml", "--commit", W, "--expect-version", AFTER, "--back"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(back.code, 0, back.text);
  assert.equal(back.lines[2], "before: " + AFTER);
  const third = /^after: ([0-9a-f-]{36})/.exec(back.lines[3])[1];
  assert.equal(third, BACK);
  assert.ok(![BEFORE, AFTER].includes(third), "a fresh third version ID");
  assert.equal(realDeploys(calls), 1);
  deployedFrom.push(readFileSync(join(older, "page/worker.ts"), "utf8"));
  assert.deepEqual(deployedFrom, ["// new\n", "// old\n"]);
  const config = calls().find(x => x.args[0] === "deploy" && !x.args.includes("--dry-run")).args;
  assert.ok(config.includes(join(older, "page.toml")), "deploys with the older checkout's settings: " + config.join(" "));
  // A forward deploy with an absolute settings path stops afterwards. Follow the command it actually prints.
  const reviewedDir = join(root, "reviewed script's $copy");
  mkdirSync(reviewedDir);
  const reviewedScript = join(reviewedDir, "deploy-page.mjs");
  writeFileSync(reviewedScript, readFileSync(SCRIPT));
  const preload = join(root, "offline-fetch.mjs");
  writeFileSync(preload, [
    "const key = process.env.CLOUDFLARE_API_TOKEN;",
    "globalThis.fetch = async (input, init = {}) => {",
    "  const url = String(input);",
    "  if (url === process.env.TEST_SUBDOMAIN_URL) {",
    "    if (init.headers?.authorization !== \"Bearer \" + key) throw new Error(\"unexpected key\");",
    "    return Response.json({ success: true, result: { subdomain: \"example-sub\" } });",
    "  }",
    "  if (url.startsWith(\"https://page.example.com/\")) {",
    "    return new Response(null, { status: 302, headers: { location: \"https://team.cloudflareaccess.com/cdn-cgi/access/login/page.example.com\" } });",
    "  }",
    "  if (new URL(url).hostname.endsWith(\".workers.dev\")) return new Response(null, { status: 404 });",
    "  throw new Error(\"unexpected request in offline test\");",
    "};",
  ].join("\n"));
  const childEnv = {
    PATH: dirname(process.execPath) + ":" + (process.env.PATH ?? ""),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    TMPDIR: tmpdir(),
    CLOUDFLARE_API_TOKEN: KEY,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    TEST_SUBDOMAIN_URL: "https://" + "api.cloudflare.com" + "/client/v4/accounts/" + ACCOUNT + "/workers/subdomain",
    NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
  };
  const FOURTH = AFTER;
  const FIFTH = "99999999-9999-4999-8999-999999999999";
  const absoluteConfig = join(newer, CUSTOM_CONFIG);
  assert.ok(isAbsolute(absoluteConfig));
  calls = fakeWrangler(newer, { status: status(BACK), statusAfter: status(FOURTH), secrets: secrets(SECRETS_ROUTES), secretsAfter: { stdout: "" } });
  const stopped = spawnSync(process.execPath, [reviewedScript, "--config", absoluteConfig, "--commit", L, "--expect-version", BACK, "--deploy"], { cwd: newer, env: childEnv, encoding: "utf8" });
  assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
  assert.equal(realDeploys(calls), 1, stopped.stdout);
  assert.ok(!stopped.stdout.includes("--config " + absoluteConfig), stopped.stdout);
  const printed = / and run: (node .* --back) \(use the copy of the script/.exec(stopped.stdout)?.[1];
  assert.ok(printed, stopped.stdout);
  assert.ok(!printed.includes(newer), "the way back must not name the newer checkout: " + printed);
  assert.ok(printed.includes("<older merged commit>"), printed);
  const recovery = printed.replace("<older merged commit>", W);

  // The checkout check still refuses the newer checkout's settings.
  calls = fakeWrangler(older, { status: status(FOURTH), statusAfter: status(FIFTH), secrets: secrets(SECRETS_ROUTES) });
  const cross = await runScript(older, ["--config", absoluteConfig, "--commit", W, "--expect-version", FOURTH, "--back"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(cross.code, 1, cross.text);
  assert.match(cross.text, /belongs to another checkout/);
  assert.equal(realDeploys(calls), 0);

  calls = fakeWrangler(older, { status: status(FOURTH), statusAfter: status(FIFTH), secrets: secrets(SECRETS_ROUTES) });
  const recovered = spawnSync("/bin/sh", ["-c", recovery], { cwd: older, env: childEnv, encoding: "utf8" });
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr + "\ncommand: " + recovery);
  const summary = recovered.stdout.trimEnd().split("\n");
  assert.equal(summary.length, 4, recovered.stdout);
  assert.match(summary[0], /^what: went back to /);
  assert.ok(summary[0].includes(W), recovered.stdout);
  assert.equal(summary[2], "before: " + FOURTH);
  const fresh = /^after: ([0-9a-f-]{36})/.exec(summary[3])?.[1];
  assert.equal(fresh, FIFTH);
  assert.ok(![BEFORE, AFTER, BACK, FOURTH].includes(fresh), "a fresh version ID");
  assert.equal(realDeploys(calls), 1);
  const recoveryDeploy = calls().find(x => x.args[0] === "deploy" && !x.args.includes("--dry-run"));
  assert.ok(recoveryDeploy.args.includes(join(older, CUSTOM_CONFIG)), recoveryDeploy.args.join(" "));
  assert.ok(!recovered.stdout.includes(KEY) && !stopped.stdout.includes(KEY));
});

test("a stop after the deploy with settings outside the checkout asks for the older checkout's settings", async () => {
  const c = checkout();
  const external = join(dirname(c.work), "external.toml");
  writeFileSync(external, ROUTES);
  fakeWrangler(c.work, { status: status(BEFORE), statusAfter: status(AFTER), secrets: secrets(SECRETS_ROUTES), secretsAfter: { stdout: "" } });
  const r = await runScript(c.work, ["--config", external, "--commit", c.merged, "--expect-version", BEFORE, "--deploy"], { fetch: fakeFetch(routesAnswers()) });
  assert.equal(r.code, 1, r.text);
  assert.ok(r.text.includes("--config <settings file of the older checkout> --commit <older merged commit>"), r.text);
  assert.ok(r.text.includes("Replace <settings file of the older checkout> with the older checkout's own settings file."), r.text);
  assert.ok(!r.text.includes(external), r.text);
});
