import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  buildRequest, formatSafeError, loadConfig, parseArgs, parseEnvText, runCli, validateBoardUrl,
} from "../scripts/cos-board.mjs";

// Ignore this checkout's private config, if it has one.
const generic = { BOARD_PRIVATE_CONFIG: resolve("test/generic-config.json") };

test("parseEnvText handles comments, export prefixes, and quoted values", () => {
  const vars = parseEnvText(`
    # comment
    export BOARD_URL="https://board.example.invalid"
    TOKEN_COS='secret-token-123'
    ALLOW_INSECURE_LOCALHOST=1
  `);
  assert.deepEqual(vars, {
    BOARD_URL: "https://board.example.invalid",
    TOKEN_COS: "secret-token-123",
    ALLOW_INSECURE_LOCALHOST: "1",
  });
});

test("validateBoardUrl enforces https unless ALLOW_INSECURE_LOCALHOST=1 on localhost", () => {
  assert.equal(validateBoardUrl("https://board.example.invalid/"), "https://board.example.invalid");
  assert.throws(() => validateBoardUrl("http://board.example.invalid"), /invalid_board_url/);
  assert.throws(() => validateBoardUrl("http://127.0.0.1:8787"), /invalid_board_url/);
  assert.equal(validateBoardUrl("http://127.0.0.1:8787", true), "http://127.0.0.1:8787");
  assert.equal(validateBoardUrl("http://localhost:8787", true), "http://localhost:8787");
  assert.throws(() => validateBoardUrl("https://user:pass@board.example.invalid"), /invalid_board_url/);
  assert.throws(() => validateBoardUrl("https://board.example.invalid/extra"), /invalid_board_url/);
});

test("loadConfig loads zone env file, rejects path traversal, and validates token", () => {
  const token = randomUUID();
  const files = {
    "/tmp/cfg/zone-b.env": `BOARD_URL=https://board.example.invalid\nTOKEN_COS=${token}\n`,
  };
  const readFile = path => {
    if (!Object.hasOwn(files, path)) throw new Error("ENOENT");
    return files[path];
  };
  assert.deepEqual(
    loadConfig({ zone: "zone-b", env: {}, readFile, configDir: "/tmp/cfg" }),
    { origin: "https://board.example.invalid", token },
  );
  assert.throws(
    () => loadConfig({ zone: "../escape", env: {}, readFile, configDir: "/tmp/cfg" }),
    /invalid_zone/,
  );
  assert.throws(
    () => loadConfig({ env: { BOARD_URL: "https://board.example.invalid", TOKEN_COS: "bad token" } }),
    /invalid_cos_token/,
  );
});

test("loadConfig derives the default zone directory from XDG_CONFIG_HOME, else HOME", () => {
  const token = randomUUID();
  const files = {
    "/xdg/agent-board/zone-b.env": `BOARD_URL=https://board.example.invalid\nTOKEN_COS=${token}\n`,
    "/home/someone/.config/agent-board/zone-b.env": `BOARD_URL=https://board.example.invalid\nTOKEN_COS=${token}\n`,
  };
  const read = [];
  const readFile = path => {
    read.push(path);
    if (!Object.hasOwn(files, path)) throw new Error("ENOENT");
    return files[path];
  };
  const expected = { origin: "https://board.example.invalid", token };
  assert.deepEqual(loadConfig({ zone: "zone-b", env: { ...generic, HOME: "/home/someone" }, readFile }), expected);
  assert.deepEqual(loadConfig({ zone: "zone-b", env: { ...generic, HOME: "/nowhere", XDG_CONFIG_HOME: "/xdg" }, readFile }), expected);
  assert.deepEqual(read, ["/home/someone/.config/agent-board/zone-b.env", "/xdg/agent-board/zone-b.env"]);
  assert.throws(() => loadConfig({ zone: "zone-b", env: generic, readFile }), /config_dir_unknown/);
});

test("loadConfig uses the private config's folder and reports an unreadable private config", () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-board-"));
  try {
    const env = { BOARD_PRIVATE_CONFIG: join(dir, "config.json"), HOME: "/home/someone" };
    assert.throws(() => loadConfig({ zone: "zone-b", env, readFile: () => "" }), /private_config_invalid/);
    writeFileSync(env.BOARD_PRIVATE_CONFIG, JSON.stringify({ config_dir: "/example/zones" }));
    const token = randomUUID();
    const readFile = path => {
      assert.equal(path, "/example/zones/zone-b.env");
      return `BOARD_URL=https://board.example.invalid\nTOKEN_COS=${token}\n`;
    };
    assert.equal(loadConfig({ zone: "zone-b", env, readFile }).token, token);
  } finally {
    rmSync(dir, { recursive: true });
  }
  assert.match(formatSafeError(new Error("private_config_invalid")), /private_config_invalid/);
});

test("parseArgs and buildRequest support every CoS REST subcommand", () => {
  const origin = "https://board.example.invalid";
  const token = randomUUID();
  const ctx = {
    origin, token,
    readFile: path => path === "/tmp/msg.txt" ? "Body from file" : (() => { throw new Error("ENOENT"); })(),
  };

  // projects
  assert.deepEqual([buildRequest(parseArgs(["overview"]), ctx)].map(({ method, url }) => [method, new URL(url).pathname]), [["GET", "/api/overview"]]);
  const rProjects = buildRequest(parseArgs(["--zone", "zone-b", "projects"]), ctx);
  assert.equal(rProjects.method, "GET");
  assert.equal(rProjects.url, `${origin}/api/projects`);
  assert.equal(rProjects.headers.authorization, `Bearer ${token}`);

  const rZone = buildRequest(parseArgs(["--zone", "zone-b", "zone"]), ctx);
  assert.equal(`${rZone.method} ${rZone.url}`, `GET ${origin}/api/zone`);
  assert.throws(() => parseArgs(["zone", "extra"]), /unexpected_arguments/);

  // agents
  const rAgents = buildRequest(parseArgs(["agents", "sample"]), ctx);
  assert.equal(rAgents.method, "GET");
  assert.equal(rAgents.url, `${origin}/api/projects/sample/agents`);

  // read
  const rRead = buildRequest(parseArgs(["read", "sample", "--since-seq", "42", "--limit", "10", "--no-ack"]), ctx);
  assert.equal(rRead.method, "GET");
  assert.equal(rRead.url, `${origin}/api/projects/sample/posts?since_seq=42&limit=10&ack=false`);
  // The guides write ack=false, so that spelling works too.
  assert.deepEqual(parseArgs(["read", "sample", "--ack=false"]), parseArgs(["read", "sample", "--no-ack"]));

  // post with --body-file and optional fields
  const rPost = buildRequest(parseArgs([
    "post", "sample", "--to", "claude1", "--body-file", "/tmp/msg.txt",
    "--title", "Update", "--kind", "status", "--reply-to", "11",
  ]), ctx);
  assert.equal(rPost.method, "POST");
  assert.equal(rPost.url, `${origin}/api/projects/sample/posts`);
  assert.deepEqual(JSON.parse(rPost.body), {
    to: "claude1", body: "Body from file", title: "Update", kind: "status", reply_to: 11,
  });

  assert.deepEqual([["--wake"], ["--no-wake"], []].map(flags =>
    JSON.parse(buildRequest(parseArgs(["post", "sample", "--to", "all", "--body", "x", ...flags]), ctx).body).wake), [true, false, undefined]);
  // done says whether the task that the post replies to is finished. Without the flag, the post says nothing about it.
  assert.deepEqual([["--done"], ["--not-done"], []].map(flags =>
    JSON.parse(buildRequest(parseArgs(["post", "sample", "--to", "claude1", "--reply-to", "7", "--body", "x", ...flags]), ctx).body).done), [true, false, undefined]);
  for (const [to, kind] of [["operator", "note"], ["all", "plan"]]) {
    const { body } = buildRequest(parseArgs(["post", "sample", "--to", to, "--kind", kind, "--title", "t", "--body", "x"]), ctx);
    assert.deepEqual(JSON.parse(body), { to, body: "x", title: "t", kind });
  }

  // register
  const rReg = buildRequest(parseArgs(["register", "sample", "--status", "busy", "--replace"]), ctx);
  assert.equal(rReg.method, "POST");
  assert.equal(rReg.url, `${origin}/api/projects/sample/agents`);
  assert.deepEqual(JSON.parse(rReg.body), { harness: "cos", status: "busy", replace: true });

  // heartbeat
  const rHb = buildRequest(parseArgs(["heartbeat", "sample", "--status", "idle"]), ctx);
  assert.equal(rHb.method, "POST");
  assert.equal(rHb.url, `${origin}/api/projects/sample/agents/heartbeat`);
  assert.deepEqual(JSON.parse(rHb.body), { status: "idle" });

  // validation errors
  assert.throws(() => parseArgs(["post", "sample", "--to", "nobody", "--body", "hi"]), /invalid_to/);
  assert.throws(() => parseArgs(["post", "sample", "--to", "claude1", "--body", "a", "--body-file", "b"]), /conflicting_body_flags/);
  assert.throws(() => parseArgs(["heartbeat", "sample"]), /invalid_status/);
  assert.throws(() => parseArgs(["read", "sample", "--limit", "101"]), /invalid_limit/);
});

test("read sends max_bytes only when supplied and requires a positive integer", () => {
  const ctx = { origin: "https://board.example.invalid", token: randomUUID() };
  const read = ["read", "sample"];
  const posts = `${ctx.origin}/api/projects/sample/posts`;
  assert.equal(buildRequest(parseArgs(read), ctx).url, posts);
  const parsed = parseArgs([...read, "--max-bytes", "262144", "--no-ack"]);
  assert.equal(parsed.max_bytes, 262144);
  assert.equal(buildRequest(parsed, ctx).url, `${posts}?max_bytes=262144&ack=false`);
  assert.throws(() => parseArgs([...read, "--max-bytes"]), /missing_value:--max-bytes/);
  for (const value of ["0", "-1", "4096.5", "lots"]) {
    assert.throws(() => parseArgs([...read, "--max-bytes", value]), /invalid_max_bytes/);
  }
  assert.deepEqual(JSON.parse(formatSafeError(new Error("invalid_max_bytes"))), { error: "invalid_max_bytes" });
});

test("read --post opens one whole post on every board version and never moves the cursor", async () => {
  const env = { BOARD_URL: "https://board.example.invalid", TOKEN_COS: randomUUID() };
  const open = async (posts, args = ["--post", "42"], errors = []) => {
    const seen = { urls: [], out: [], err: [] };
    seen.code = await runCli(["read", "sample", ...args], {
      wait: async () => {},
      env, stdout: text => seen.out.push(JSON.parse(text)), stderr: text => seen.err.push(JSON.parse(text)),
      fetchImpl: async url => {
        seen.urls.push(url);
        if (errors.length) {
          const [status, error] = errors.shift();
          return Response.json({ error }, { status });
        }
        return Response.json({ posts, has_more: true, last_read_seq: 90, offers: [], offers_more: 0 });
      },
    });
    return seen;
  };
  const post = { id: 42, body: "the whole text" };
  const found = await open([post]);
  const url = `${env.BOARD_URL}/api/projects/sample/posts?`;
  const direct = url + "post_id=42&ack=false";
  const fallback = url + "since_seq=41&limit=1&ack=false";
  assert.deepEqual(found.urls, [direct]);
  // has_more and the offers of this read would only mislead.
  assert.deepEqual([found.code, found.out], [0, [{ posts: [post] }]]);
  const legacy = await open([post], undefined, [[400, "invalid_query"]]);
  assert.deepEqual([legacy.urls, legacy.out], [[direct, fallback], found.out]);
  const refused = await open([post], undefined, [[400, "invalid_query"], [400, "invalid_query"]]);
  assert.deepEqual([refused.urls, refused.code], [[direct, fallback], 1]);
  const limited = [429, "rate_limited"], old = [400, "invalid_query"];
  for (const [errors, urls] of [
    [[limited, old], [direct, direct, fallback]],
    [[old, limited], [direct, fallback, fallback]],
  ]) {
    const retry = await open([post], undefined, errors);
    assert.deepEqual([retry.urls, retry.out], [urls, found.out]);
  }
  const twice = await open([post], undefined, [limited, old, limited]);
  assert.deepEqual([twice.urls, twice.code], [[direct, direct, fallback], 1]);
  const absent = await open([], undefined, [[404, "post_not_found"]]);
  assert.deepEqual([absent.urls, absent.err], [[direct], [{ error: "post_not_found" }]]);
  const failed = await open([], undefined, [[500, "internal_error"]]);
  assert.deepEqual([failed.urls, failed.code], [[direct], 1]);
  for (const posts of [[], [{ id: 43, body: "another post" }]]) {
    const missing = await open(posts, undefined, [[400, "invalid_query"]]);
    assert.deepEqual([missing.code, missing.out, missing.err], [1, [], [{ error: "post_not_found" }]]);
  }
  for (const [args, error] of [
    [["--post", "0"], "invalid_post_id"], [["--post", "x"], "invalid_post_id"], [["--post"], "missing_value:--post"],
    [["--post", "42", "--since-seq", "3"], "unexpected_arguments"], [["--no-ack", "--post", "42"], "unexpected_arguments"],
  ]) {
    const refused = await open([post], args);
    assert.deepEqual([refused.urls, refused.err.map(e => e.error)], [[], [error]]);
  }
});

test("a refused command says how to call it, without repeating what was typed", async () => {
  const secret = "tok_" + randomUUID();
  for (const [args, error, usage] of [
    [["read", "--project", secret], "invalid_project_id", /^read <project_id> \[--since-seq N\].*\nread <project_id> --post N$/],
    [["--zone", "read", "post", "sample", "--text", secret], "unknown_flag", /^post <project_id> --to <target> .*\[--wake \| --no-wake\] \[--done \| --not-done\]$/],
    [["heartbeat", "sample", "--status", secret], "invalid_status", /^heartbeat <project_id> --status <idle\|busy\|offline>$/],
    [["agents"], "missing_project_id", /^agents <project_id>$/],
    [["zone", secret], "unexpected_arguments", /^zone$/],
    [[secret], "unknown_command", /^zone\nprojects\noverview\nagents <project_id>\nread .*\nheartbeat .*$/s],
    // The right command after a wrong flag, and a text that is also a command.
    [["--zone=" + secret, "post", "sample", "--to", "all"], "unknown_command", /^zone\nprojects\noverview\n.*\nheartbeat .*$/s],
    [["send", "sample", "--message", "zone"], "unknown_command", /^zone\nprojects\noverview\n.*\nheartbeat .*$/s],
    [["--zone"], "missing_value:--zone", /^zone\nprojects\noverview\n.*\nheartbeat .*$/s],
  ]) {
    const out = [], err = [];
    assert.equal(await runCli(args, { env: {}, stdout: s => out.push(s), stderr: s => err.push(s) }), 1);
    assert.deepEqual([out.length, err.length], [0, 1]);
    assert.ok(!err[0].includes(secret));
    const refused = JSON.parse(err[0]);
    assert.equal(refused.error, error);
    assert.equal(refused.usage[0], "cos-board.mjs [--zone <zone> | --env-file <path>] <command> ...");
    assert.match(refused.usage.slice(1).join("\n"), usage);
  }
});

test("formatSafeError and runCli never leak tokens or raw exception strings", async () => {
  const secretToken = "tok_" + randomUUID();
  const out = [];
  const err = [];
  // Fetch throws an error containing the secret token and URL.
  const code = await runCli(["projects"], {
    env: { BOARD_URL: "https://board.example.invalid", TOKEN_COS: secretToken },
    fetchImpl: async () => { throw new Error(`ECONNREFUSED Bearer ${secretToken}`); },
    stdout: s => out.push(s),
    stderr: s => err.push(s),
  });
  assert.equal(code, 1);
  assert.equal(out.length, 0);
  assert.equal(err.length, 1);
  assert.deepEqual(JSON.parse(err[0]), { error: "request_failed" });
  assert.ok(!err[0].includes(secretToken));

  // Unknown raw error message is collapsed to unexpected_error.
  const safe = formatSafeError(new Error(`leaked ${secretToken}`));
  assert.deepEqual(JSON.parse(safe), { error: "unexpected_error" });
  assert.ok(!safe.includes(secretToken));
});

test("runCli sanitizes non-2xx HTTP error responses so raw bodies never leak tokens", async () => {
  const secretToken = "tok_" + randomUUID();
  const err1 = [];
  const code1 = await runCli(["projects"], {
    env: { BOARD_URL: "https://board.example.invalid", TOKEN_COS: secretToken },
    fetchImpl: async () => new Response(JSON.stringify({
      error: "session_already_registered",
      hint: `Bearer ${secretToken}`,
    }), { status: 409, headers: { "content-type": "application/json" } }),
    stdout: () => {},
    stderr: s => err1.push(s),
  });
  assert.equal(code1, 1);
  assert.deepEqual(JSON.parse(err1[0]), {
    error: "http_error",
    status: 409,
    api_error: "session_already_registered",
  });
  assert.ok(!err1[0].includes(secretToken));

  const err2 = [];
  const code2 = await runCli(["projects"], {
    env: { BOARD_URL: "https://board.example.invalid", TOKEN_COS: secretToken },
    fetchImpl: async () => new Response(JSON.stringify({
      error: `Bearer ${secretToken}`,
    }), { status: 500, headers: { "content-type": "application/json" } }),
    stdout: () => {},
    stderr: s => err2.push(s),
  });
  assert.equal(code2, 1);
  assert.deepEqual(JSON.parse(err2[0]), { error: "http_error", status: 500 });
  assert.ok(!err2[0].includes(secretToken));
});

test("CoS retries a limiter-rejected post once after Retry-After with the same input and a fresh timeout", async () => {
  const calls = [], out = [];
  const code = await runCli(["post", "sample", "--to", "codex", "--body", "one post"], {
    env: { BOARD_URL: "https://board.example.invalid", TOKEN_COS: randomUUID() },
    async fetchImpl(url, options) {
      calls.push({ url, ...options });
      return calls.length === 1
        ? Response.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": "12" } })
        : Response.json({ id: 9 }, { status: 201 });
    },
    wait: ms => calls.push(ms), stdout: s => out.push(JSON.parse(s)), stderr: assert.fail,
  });
  assert.equal(code, 0);
  assert.deepEqual(out, [{ id: 9 }]);
  assert.equal(calls.length, 3);
  const [{ signal: first, ...post }, delay, { signal: second, ...retry }] = calls;
  assert.equal(delay, 12_000);
  assert.equal(post.method, "POST");
  assert.equal(post.redirect, "error");
  assert.deepEqual(retry, post);
  assert.notEqual(first, second);
});

test("CoS bounds its wait, retries only once and never replays an ambiguous mutation or receipt", async () => {
  for (const [args, response, expected] of [
    [["projects"], () => new Response("wait", { status: 429, headers: { "Retry-After": "9999" } }), ["GET", 300_000, "GET"]],
    [["read", "sample"], () => Response.json({ error: "unknown" }, { status: 429 }), ["GET"]],
    [["register", "sample"], () => Response.json({ error: "unknown" }, { status: 429 }), ["POST"]],
    [["heartbeat", "sample", "--status", "idle"], () => Response.json({ error: "rate_limited" }, { status: 503 }), ["POST"]],
    [["post", "sample", "--to", "cos", "--body", "hi"], () => { throw new Error("timeout"); }, ["POST"]],
  ]) {
    const calls = [], errors = [];
    const code = await runCli(args, {
      env: { BOARD_URL: "https://board.example.invalid", TOKEN_COS: randomUUID() },
      async fetchImpl(_, options) { calls.push(options.method); return response(); },
      wait: ms => calls.push(ms), stdout: assert.fail, stderr: s => errors.push(JSON.parse(s)),
    });
    assert.equal(code, 1);
    assert.equal(errors.length, 1);
    assert.deepEqual(calls, expected);
  }
});
