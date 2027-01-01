import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const CONFIRM = ["--confirm", "demo"];
const LATER = "scripts/swarm-delete.sh --project-id demo --leftovers";
const session = {
  claude1: "session_demo1", claude1Old: "session_demo1_old", claude2: "session_demo2",
  codex: "a0b1c2d3-0000-4000-8000-e0e0e0e00001",
  cursor: "bc-a0b1c2d3-0000-4000-8000-e0e0e0e00002", otherCursor: "bc-a0b1c2d3-0000-4000-8000-e0e0e0e00003",
};

// Two machines: the caller's (home/) and the seat host's (server/). The board, SSH, sudo and systemd-run are
// stand-ins. flock and the scripts are real.
function fixture(t, { seatHost = true, demo = {}, other = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "clear-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (...path) => join(dir, ...path);
  for (const folder of ["bin", "home", "server", "tmp", "etc", "var/zone-a", "local/sample", "home/acct1", "home/acct2", "server/acct1", "server/acct2"]) mkdirSync(at(folder), { recursive: true });
  for (const name of ["bash", "env", "dirname", "flock", "cat", "python3", "date", "sleep"]) symlinkSync("/usr/bin/" + name, at("bin", name));
  symlinkSync(process.execPath, at("bin/node"));
  const stub = (name, script) => writeFileSync(at("bin", name), "#!/usr/bin/bash\nset -eu\n" + script, { mode: 0o700 });
  const log = at("events");
  const home = at(seatHost ? "server" : "home");
  const attempted = () => existsSync(at("attempted"));
  writeFileSync(at("stand-in"), standIn);
  stub("claude", `
    id=""; prev=""; text=""
    for arg in "$@"; do
      [[ $prev == --cloud ]] && id=$arg
      [[ $prev == -p ]] && text=$arg
      prev=$arg
    done
    echo "claude: $CLAUDE_CONFIG_DIR $id $(date +%s%3N)" >> ${log}
    printf '%s\n' "$text" >> ${at("claude-text-")}$id
    [[ $CLAUDE_CONFIG_DIR == ${home}/acct1 || $CLAUDE_CONFIG_DIR == ${home}/acct2 ]] || exit 9
    n=0; [[ -e ${at("claude-calls-")}$id ]] && n=$(<${at("claude-calls-")}$id)
    echo $((n + 1)) > ${at("claude-calls-")}$id
    [[ -e ${at("claude-fail")} ]] && exit 1
    [[ -e ${at("claude-hang")} ]] && exec sleep 60
    if [[ -e ${at("claude-already")} ]]; then echo "This session is archived and cannot accept new messages"; exit 1; fi
    now=$(date +%s)
    if [[ ! -e ${at("claude-asked-")}$id ]]; then
      echo "$now" > ${at("claude-asked-")}$id
      if [[ -e ${at("claude-share-")}$id ]]; then printf '%s\n' "$id" >> "$(<${at("claude-share-")}$id)"; fi
      if [[ -e ${at("claude-share-codex")} ]]; then printf '%s\n' ${session.codex} >> ${at("server")}/.local/state/agent-board/launches/zone-a/demo-2/codex; fi
      exit 0
    fi
    asked=$(<${at("claude-asked-")}$id)
    delay=3; [[ -e ${at("claude-never")} ]] && delay=99999
    if (( now - asked >= delay )); then echo "This session is archived and cannot accept new messages"; exit 1; fi
    exit 0
  `);
  stub("codex", `
    echo attempted >> ${at("attempted")}
    [[ $HOME == ${home} && $PWD == "$HOME" && $(env) != *TOKEN* && $(env) != *KEY* ]]
    [[ -e scenario ]] || exit 1
    [[ $1 == --version ]] || echo "codex: $*" >> ${log}
    exec python3 ${at("stand-in")} "$@"
  `);
  stub("remote-program", `
    [[ $1 == example-host && $# == 2 ]]
    if [[ $(env) == *TOKEN* || $(env) == *KEY* ]]; then echo "settings leak" >> ${log}; fi
    kind=look; [[ $2 != *"'--confirm'"* ]] || kind=clear
    echo "seat host: $kind" >> ${log}
    [[ ! -e ${at("down")} && ! -e ${at("down-")}$kind ]] || { echo "ssh: connect to host secret-host" >&2; exit 255; }
    [[ ! -e ${at("before-")}$kind ]] || . ${at("before-")}$kind
    [[ ! -e ${at("answer")} ]] || { cat ${at("answer")}; exit; }
    env -i PATH="$PATH" bash -c "$2"
    [[ ! -e ${at("cut-")}$kind ]] || exit 255
  `);
  stub("sudo", `[[ $1 == -n ]]; shift; exec "$@"`);
  stub("systemd-run", `
    settings=(PATH="$PATH" HOME=${at("server")} NODE_OPTIONS=--import=${pathToFileURL(at("mock.mjs")).href})
    while [[ $1 == -* ]]; do
      case $1 in
        --quiet|--wait|--pipe|--collect|--uid=agent-board-zone-a) shift ;;
        --setenv=TRUST_ZONE=zone-a) settings+=("TRUST_ZONE=zone-a"); shift ;;
        -p)
          case $2 in
            EnvironmentFile=/etc/agent-board/zone-a.env) settings+=("CLAUDE_CONFIG_DIR_ACCT1=${home}/acct1" "CLAUDE_CONFIG_DIR_ACCT2=${home}/acct2" "CLAUDE_ARCHIVE_WAIT_MS=4000") ;;
            PrivateTmp=yes|RuntimeMaxSec=[0-9]*|WorkingDirectory=/opt/agent-board) ;;
            EnvironmentFile=-/etc/agent-board/zone-a-cursor.env) settings+=("CURSOR_API_KEY=$(<${at("etc/key")})") ;;
            *) exit 97 ;;
          esac
          shift 2 ;;
        *) exit 98 ;;
      esac
    done
    words=("$@")
    words=("\${words[@]/#\\/opt\\/agent-board/${resolve(".")}}")
    words=("\${words[@]/#\\/var\\/lib\\/agent-board/${at("var")}}")
    exec env -i "\${settings[@]}" "\${words[@]}"
  `);
  const url = `https://${randomUUID()}.invalid`, token = randomUUID(), key = randomUUID();
  writeFileSync(at("etc/key"), key);
  writeFileSync(at("config.json"), JSON.stringify({ zones: { "zone-a": {} }, ...(seatHost && { seat_host: ["remote-program", "example-host"] }) }));

  const agent = (agent_id, session_id) => ({ agent_id, session_id, status: "offline", updated_at: 1700 });
  const board = {
    demo: { status: "archived", repo: "example/sample", agents: [agent("claude1", session.claude1), agent("claude2", session.claude2),
      agent("codex", session.codex), agent("cursor", session.cursor), agent("cos", null)], ...demo },
    other: { status: "active", repo: "example/other", agents: [agent("cursor", session.otherCursor)], ...other },
  };
  const saveBoard = () => writeFileSync(at("board.json"), JSON.stringify(board));
  saveBoard();
  writeFileSync(at("mock.mjs"), `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    const at = name => ${JSON.stringify(dir)} + "/" + name;
    const log = text => appendFileSync(at("events"), text + "\\n");
    globalThis.fetch = async (address, init = {}) => {
      const url = new URL(address), step = init.method + " " + url.pathname;
      if (url.origin === "https://api.cursor.com") {
        log("cursor: " + step + (init.headers.authorization === "Bearer ${key}" ? "" : " with a wrong key"));
        if (existsSync(at("saved-meanwhile"))) writeFileSync(at("var/zone-a/cursor-agents.json"), readFileSync(at("saved-meanwhile")));
        if (existsSync(at("gone-" + url.pathname.split("/")[3]))) return new Response(null, { status: 404 });
        if (existsSync(at("cursor-status"))) return new Response("private detail", { status: Number(readFileSync(at("cursor-status"), "utf8")) });
        return Response.json({ id: url.pathname.split("/")[3] });
      }
      if (url.origin !== ${JSON.stringify(url)} || init.headers.authorization !== "Bearer ${token}") { log("unexpected request"); throw new Error(); }
      const board = JSON.parse(readFileSync(at("board.json"), "utf8"));
      const [, , , id, part] = url.pathname.split("/");
      if (step === "GET /api/zone") return Response.json({ trust_zone: "zone-a" });
      if (step === "GET /api/projects") {
        if (existsSync(at("no-list"))) return new Response(null, { status: 500 });
        return Response.json({ projects: Object.entries(board).map(([project_id, { repo, status }]) => ({ project_id, repo, status })) });
      }
      if (part === "agents" && existsSync(at("next-agents-" + id))) {
        // Somebody registers right after this read.
        const { agents } = board[id];
        board[id].agents = JSON.parse(readFileSync(at("next-agents-" + id), "utf8"));
        writeFileSync(at("board.json"), JSON.stringify(board));
        return Response.json({ agents });
      }
      if (part === "agents") return existsSync(at("no-agents-" + id)) ? Response.json({}, { status: Number(readFileSync(at("no-agents-" + id), "utf8")) }) : Response.json({ agents: board[id].agents });
      if (part === "posts") return Response.json({ posts: [], has_more: false });
      if (init.method === "GET") return new Response(null, { status: 405, headers: { allow: "DELETE" } });
      log("board: " + step);
      if (part === "archive") {
        board[id].status = "archived";
        writeFileSync(at("board.json"), JSON.stringify(board));
        return Response.json({ project_id: id, status: "archived" });
      }
      if (existsSync(at("refuse"))) return new Response(null, { status: 409 });
      if (existsSync(at("lost"))) return new Response(null, { status: 500 });
      if (existsSync(at("then-no-list"))) writeFileSync(at("no-list"), "");
      if (existsSync(at("then-no-agents"))) writeFileSync(at("no-agents-other"), "500");
      if (!existsSync(at("reused"))) delete board[id];
      writeFileSync(at("board.json"), JSON.stringify(board));
      return Response.json({ project_id: id, deleted: true });
    };
  `);

  // What the launchers leave.
  const agentsFile = at("var/zone-a/cursor-agents.json");
  const launches = at(seatHost ? "server" : "home", ".local/state/agent-board/launches/zone-a");
  const start = "2026-04-03T10:30:00Z-0a1b2c3d";
  const leave = (project, records) => {
    mkdirSync(join(launches, project), { recursive: true });
    for (const [seat, ids] of Object.entries(records)) writeFileSync(join(launches, project, seat), ids.map(id => `\n${start}\n${id}\n`).join(""));
    writeFileSync(join(launches, project, "lock"), "");
  };
  leave("demo", { claude1: [session.claude1Old, session.claude1], claude2: [session.claude2], codex: [session.codex], cursor: [session.cursor] });
  leave("demo-2", { claude1: ["session_other"] });
  const pins = { demo: { cursor: session.cursor }, "demo-2": { cursor: session.otherCursor } };
  writeFileSync(agentsFile, JSON.stringify(pins));

  const env = {
    PATH: at("bin"), HOME: at("home"), TMPDIR: at("tmp"), BOARD_PRIVATE_CONFIG: at("config.json"), BOARD_URL: url, TOKEN_ADMIN: token,
    TRUST_ZONE: "zone-a", NODE_OPTIONS: "--import=" + pathToFileURL(at("mock.mjs")).href, USER: "someone",
    CLAUDE_CONFIG_DIR_ACCT1: at(seatHost ? "server" : "home", "acct1"), CLAUDE_CONFIG_DIR_ACCT2: at(seatHost ? "server" : "home", "acct2"),
    CLAUDE_ARCHIVE_WAIT_MS: "4000",
    ...(!seatHost && { CURSOR_AGENTS_FILE: "var/zone-a/cursor-agents.json", CURSOR_API_KEY: key }),
  };
  const run = (program, args, extra = {}) => new Promise(done => {
    execFile(program, args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 120_000 }, (error, stdout, stderr) => {
      const output = stdout + stderr;
      for (const secret of [token, key, "secret-host", "private detail"]) assert.ok(!output.includes(secret), output);
      assert.deepEqual(readdirSync(at("tmp")), []);
      done({ status: error ? error.code ?? error.signal : 0, output });
    });
  });
  const raw = (...options) => run(resolve("scripts/swarm-delete.sh"), ["--project-id", "demo", ...options]);
  // The code at the end of a dry run. Its requests don't count.
  const shown = async (...options) => {
    const before = existsSync(log) && readFileSync(log);
    const { output } = await raw(...options);
    if (before) writeFileSync(log, before); else rmSync(log, { force: true });
    return ["--shown", /--shown ([0-9a-f]{16})\n$/.exec(output)?.[1] ?? "0".repeat(16)];
  };
  // As a person does it: first the dry run, then the same with --confirm.
  const remove = async (...options) => options.includes("--confirm") && !options.includes("--shown")
    ? raw(...options, ...await shown(...options.filter(word => !CONFIRM.includes(word)))) : raw(...options);
  const clear = (...options) => run(process.execPath, [resolve("scripts/swarm-clear.mjs"), "--project-id", "demo", "--cursor-agents-file", agentsFile, ...options],
    { HOME: at(seatHost ? "server" : "home"), CURSOR_API_KEY: key });
  const state = async () => ["--state", JSON.parse((await clear()).output).state];
  const events = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const saved = () => JSON.parse(readFileSync(agentsFile, "utf8"));
  const untouched = () => {
    assert.deepEqual(saved(), pins);
    assert.deepEqual(readdirSync(join(launches, "demo")).sort(), ["claude1", "claude2", "codex", "cursor", "lock"]);
  };
  // Only this project's part is gone.
  const cleared = () => {
    assert.deepEqual(saved(), { "demo-2": pins["demo-2"] });
    assert.deepEqual(readdirSync(launches), ["demo-2"]);
    assert.deepEqual(readdirSync(join(launches, "demo-2")).sort(), ["claude1", "lock"]);
  };
  const touch = (name, text = "") => writeFileSync(at(name), text);
  return { at, home, attempted, board, saveBoard, remove, shown, clear, state, events, untouched, cleared, touch, launches, agentsFile, agent, env };
}

const archiveCursor = `cursor: POST /v1/agents/${session.cursor}/archive`;
const deleted = "board: DELETE /api/projects/demo";
const bothSources = " (on the board now, started for this project)";
const boardOnly = " (on the board now, no matching launch record)";
const bothAtDeletion = " (on the board at deletion, started for this project)";
const startedOnly = " (started for this project)";

describe("swarm-delete and what a project leaves behind", { concurrency: 4, timeout: 180_000 }, () => {
  test("a deletion names the bots that sat there, and which of them have nothing left in the zone", async t => {
    const seat = name => ({ agent_id: name, harness: "bot", session_id: null, status: "idle", updated_at: 0 });
    const f = fixture(t, { demo: { agents: [seat("eng"), seat("mkt")] }, other: { agents: [seat("mkt")] } });
    for (const args of [[], CONFIRM]) {
      const { status, output } = await f.remove(...args);
      assert.equal(status, 0, output);
      assert.ok(output.includes('Bot           eng has no other seat in this zone. After the deletion, remove its key and its address, see "Remove a bot" in SETUP.md.\n'), output);
      assert.ok(output.includes("Bot           mkt also has a seat in the project other, so its key and its address stay.\n"), output);
      assert.doesNotMatch(output, /(eng|mkt): /);
    }
    // What counts is how it stands after the deletion.
    const late = fixture(t, { demo: { agents: [seat("eng")] } }), code = await late.shown();
    late.touch("next-agents-other", JSON.stringify([seat("eng")]));
    assert.match((await late.remove(...CONFIRM, ...code)).output, /Bot +eng also has a seat in the project other, so its key and its address stay\.\n/);
    for (const file of ["then-no-list", "then-no-agents"]) {
      const unknown = fixture(t, { demo: { agents: [seat("eng")] } });
      unknown.touch(file);
      const { output } = await unknown.remove(...CONFIRM);
      assert.match(output, /Bot +eng can have another seat in this zone, but that can't be checked now\./);
      assert.doesNotMatch(output, /has no other seat/);
    }
  });

  test("a Claude session that does not confirm stays for a person, and the deletion still finishes", async t => {
    const f = fixture(t);
    f.touch("claude-fail");
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes(`Claude archive not confirmed. A person opens https://claude.ai/code/${session.claude1}`), done.output);
    assert.doesNotMatch(done.output, /Archived the Claude session/);
    const calls = f.events().filter(line => line.startsWith("claude:"));
    assert.ok(calls.length <= 6, calls.join("\n"));
    for (const line of calls) {
      const [, dir, id] = line.split(" ");
      assert.ok(dir.endsWith(id === session.claude2 ? "/acct2" : "/acct1"), line);
    }
  });

  test("a Claude session that archives after a few seconds is confirmed, and one that never archives is not", async t => {
    const late = fixture(t);
    const done = await late.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    for (const id of [session.claude1, session.claude1Old, session.claude2]) {
      assert.ok(done.output.includes(`Archived the Claude session ${id}\n`), done.output);
      assert.ok(late.events().some(line => line.startsWith("claude:") && line.includes(id) && line.includes(id === session.claude2 ? "/acct2 " : "/acct1 ")), late.events().join("\n"));
      const text = readFileSync(late.at("claude-text-" + id), "utf8");
      assert.match(text, new RegExp(`Archive exactly the session ${id}, which is this one`));
      assert.match(text, /The project of this session is gone, and its operator has approved archiving this session/);
      assert.ok(text.trim().split("\n").every(line => line.includes(id)), text);
    }
    late.cleared();

    const never = fixture(t);
    never.touch("claude-never");
    const held = await never.remove(...CONFIRM);
    assert.equal(held.status, 0, held.output);
    assert.doesNotMatch(held.output, /Archived the Claude session/);
    assert.ok(held.output.includes(`Claude archive not confirmed. A person opens https://claude.ai/code/${session.claude1}`), held.output);
    never.cleared();
  });

  test("a hanging Claude command is stopped, three sessions start together, and the cleanup still finishes", async t => {
    const hang = fixture(t);
    hang.touch("claude-hang");
    const started = Date.now();
    const stuck = await hang.remove(...CONFIRM);
    assert.equal(stuck.status, 0, stuck.output);
    assert.ok(Date.now() - started >= 20_000, "the hanging command was not waited out");
    assert.ok(Date.now() - started < 90_000, "the hang was not left running");
    assert.doesNotMatch(stuck.output, /Archived the Claude session/);
    hang.cleared();

    const many = fixture(t);
    const together = await many.remove(...CONFIRM);
    assert.equal(together.status, 0, together.output);
    const first = many.events().filter(line => line.startsWith("claude:")).map(line => Number(line.trim().split(" ").at(-1)));
    assert.ok(first.length >= 3, first.join(" "));
    assert.ok(Math.max(...first.slice(0, 3)) - Math.min(...first.slice(0, 3)) < 1500, first.join(" "));
    many.cleared();
  });

  test("the production wait for a Claude check is 90 seconds, and each call has 20", () => {
    const clear = readFileSync("scripts/swarm-clear.mjs", "utf8");
    const remove = readFileSync("scripts/swarm-delete.sh", "utf8");
    assert.match(clear, /CLAUDE_ARCHIVE_WAIT_MS === undefined \? 90_000/);
    assert.match(clear, /child\.kill\("SIGKILL"\)/);
    assert.match(clear, /20_000/);
    assert.match(remove, /\+ \(claude \? 130 : 0\)/);
  });

  for (const seatHost of [true, false]) {
    test(`a deletion shows and then clears what is left on ${seatHost ? "the seat host" : "this computer"}`, async t => {
      const f = fixture(t, { seatHost, demo: { status: "active" } });
      writeFileSync(join(f.home, "scenario"), "already");
      const place = seatHost ? "the seat host" : "this computer";
      const look = seatHost ? ["seat host: look"] : [], clear = seatHost ? ["seat host: clear"] : [];
      // With a folder, the command changes into it, and relative paths still have to fit.
      const preview = await f.remove("--archive", "--directory", f.at("local"));
      assert.equal(preview.status, 0, preview.output);
      for (const [seat, id] of [["claude1", session.claude1], ["claude1", session.claude1Old], ["claude2", session.claude2]]) {
        assert.ok(preview.output.includes(`  ${seat}: ${id}${id === session.claude1Old ? startedOnly : bothSources}\n    This command tries to archive it and checks the result. If unconfirmed, a person checks https://claude.ai/code/${id}\n`), preview.output);
      }
      assert.ok(preview.output.includes(`  codex: ${session.codex}${bothSources}\n    This command tries to archive it and checks the result. If unconfirmed, a person checks https://chatgpt.com/local/${session.codex}\n`));
      assert.ok(preview.output.includes(`  cursor: ${session.cursor}${bothSources}\n    This command archives it.\n`));
      assert.ok(preview.output.includes(`Left on ${place}: its launch records and its saved Cursor agent. Would be cleared after the deletion.\n`));
      assert.doesNotMatch(preview.output, /cos:|no matching launch record|session_other/);
      assert.deepEqual(f.events(), look);
      assert.ok(!f.attempted());
      f.untouched();

      const done = await f.remove("--archive", "--directory", f.at("local"), ...CONFIRM);
      assert.equal(done.status, 0, done.output);
      assert.doesNotMatch(done.output, /This command archives it/);
      assert.ok(done.output.includes(`Archived the Claude session ${session.claude1}\n`), done.output);
      assert.ok(done.output.includes(`Archived the Claude session ${session.claude2}\n`), done.output);
      assert.ok(done.output.includes(`Cleared on ${place}: its launch records and its saved Cursor agent.\n`), done.output);
      assert.ok(done.output.includes(`Archived the Codex thread ${session.codex}\nArchived the Cursor agent ${session.cursor}\n`), done.output);
      for (const id of [session.claude1, session.claude1Old, session.claude2, session.codex]) assert.ok(done.output.includes(id));
      // Nothing is archived or cleared before the board has confirmed the deletion.
      assert.deepEqual(f.events().slice(look.length).filter(line => !line.startsWith("claude:")), [...look, "board: POST /api/projects/demo/archive", deleted, ...clear,
        `codex: resume --cloud ${session.codex}`, archiveCursor]);
      assert.ok(done.output.includes(`Archived the Codex thread ${session.codex}\n`), done.output);
      f.cleared();

      // Once more, by both ways. Nothing is left, so nothing happens.
      const count = f.events().length;
      const again = await f.remove("--leftovers", ...CONFIRM);
      assert.equal(again.status, 0, again.output);
      assert.doesNotMatch(again.output, /Sessions\s+\(none\)/);
      assert.match(again.output, /Check the list printed at deletion for Claude, Codex and Cursor sessions/);
      assert.ok(again.output.includes(`Left on ${place}: nothing\n`));
      assert.equal((await f.clear(...CONFIRM, ...await f.state())).status, 0);
      assert.deepEqual(f.events().slice(count), look);
      f.cleared();
    });
  }

  test("if the seat host can't be reached, the deletion counts and the named command clears the rest later", async t => {
    const f = fixture(t);
    f.touch("down");
    const preview = await f.remove();
    assert.equal(preview.status, 0, preview.output);
    assert.ok(preview.output.includes(`Left on the seat host: can't be read now. To clear it after the deletion: ${LATER}\n`), preview.output);
    // Without the launch records, no agent is archived, but its ID is still named.
    assert.ok(preview.output.includes(`  cursor: ${session.cursor} (on the board now)\n    A person archives it at https://cursor.com/agents, if no other project uses it\n`));
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 3, done.output);
    assert.match(done.output, /Deleted project demo/);
    assert.ok(done.output.includes(`Not cleared: what the project left on the seat host. To clear it: ${LATER}\n`), done.output);
    assert.deepEqual(f.events(), ["seat host: look", "seat host: look", deleted]);
    f.untouched();
    const down = await f.remove("--leftovers", ...CONFIRM);
    assert.equal(down.status, 1);
    assert.match(down.output, /Nothing was changed\. What is left on the seat host can't be read now/);

    rmSync(f.at("down"));
    const later = await f.remove("--leftovers");
    assert.equal(later.status, 0, later.output);
    // Now the launch records also name the session that isn't on the board.
    for (const id of [session.claude1, session.claude1Old, session.claude2, session.codex, session.cursor]) assert.ok(later.output.includes(id), id);
    assert.match(later.output, /Dry run\. To clear it, repeat with --confirm demo --shown [0-9a-f]{16}\n$/);
    f.untouched();
    const last = await f.remove("--leftovers", ...CONFIRM);
    assert.equal(last.status, 0, last.output);
    f.cleared();
    assert.doesNotMatch(last.output, /This command archives it/);
    assert.ok(last.output.includes(`Archived the Cursor agent ${session.cursor}`));
    assert.ok(f.events().includes(archiveCursor));
  });

  test("a connection that breaks while clearing is reported, and repeating it does no harm", async t => {
    for (const kind of ["down-clear", "cut-clear"]) {
      const f = fixture(t);
      f.touch(kind);
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 3, done.output);
      assert.ok(done.output.includes(`Not confirmed: something of the project can still be on the seat host. To clear it: ${LATER}\n`), done.output);
      assert.ok(done.output.includes(`Archive status unknown for the Cursor agent ${session.cursor}. No confirmation came from the seat host. A person checks whether it still needs archiving at https://cursor.com/agents, if no other project uses it\n`));
      if (kind === "down-clear") f.untouched(); else f.cleared();
      rmSync(f.at(kind));
      const again = await f.remove("--leftovers", ...CONFIRM);
      assert.equal(again.status, 0, again.output);
      f.cleared();
    }
  });

  test("nothing is cleared or archived unless the board confirms the deletion", async t => {
    for (const reason of ["refuse", "lost"]) {
      const f = fixture(t);
      f.touch(reason);
      const child = await f.remove(...CONFIRM);
      assert.equal(child.status, 1, child.output);
      assert.deepEqual(f.events(), ["seat host: look", deleted]);
      assert.ok(!f.attempted());
      f.untouched();
      // The project is still there, so the later command refuses without asking the seat host.
      const later = await f.remove("--leftovers", ...CONFIRM);
      assert.equal(later.status, 1);
      assert.match(later.output, /still on the board, or its ID is used again\. Nothing was changed/);
      assert.deepEqual(f.events(), ["seat host: look", deleted]);
      assert.ok(!f.attempted());
      f.untouched();
    }
  });

  test("if the ID is used again before the clearing, nothing of the new project is cleared or archived", async t => {
    const REUSED = /Not cleared: a new project uses the ID demo now\. "When a project is deleted" in SETUP\.md says/;
    // The new project is on the board right after the deletion, or right after the later command has looked.
    const f = fixture(t);
    f.touch("reused");
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 3, done.output);
    assert.match(done.output, REUSED);
    assert.deepEqual(f.events(), ["seat host: look", deleted]);
    f.untouched();

    const g = fixture(t);
    g.touch("board-again.json", JSON.stringify(g.board));
    delete g.board.demo;
    g.saveBoard();
    const code = await g.shown("--leftovers");
    g.touch("before-look", `cat ${g.at("board-again.json")} > ${g.at("board.json")}`);
    const later = await g.remove("--leftovers", ...CONFIRM, ...code);
    assert.equal(later.status, 3, later.output);
    assert.match(later.output, REUSED);
    assert.deepEqual(g.events(), ["seat host: look"]);
    g.untouched();

    // Nobody knows whether it's used again.
    const h = fixture(t);
    h.touch("then-no-list");
    const unknown = await h.remove(...CONFIRM);
    assert.equal(unknown.status, 3, unknown.output);
    assert.ok(unknown.output.includes(`Not cleared: can't check whether the ID is used again. To clear what is left on the seat host: ${LATER}\n`), unknown.output);
    assert.deepEqual(h.events(), ["seat host: look", deleted]);
    h.untouched();
  });

  test("if a new project starts its agents after the last check, its records and its agent stay", async t => {
    const elsewhere = { other: { agents: [{ agent_id: "cursor", session_id: session.cursor }] } };
    for (const [what, change, setup] of [
      ["launch record", f => `echo session_new >> ${join(f.launches, "demo/claude1")}`],
      ["Cursor agent", f => `echo '{"demo":{"cursor":"${session.otherCursor}"}}' > ${f.agentsFile}`],
      ["Cursor agent, and the old one isn't archived because it works elsewhere", f => `echo '{"demo":{"cursor":"${session.otherCursor}"}}' > ${f.agentsFile}`, elsewhere],
    ]) {
      const f = fixture(t, setup);
      f.touch("before-clear", change(f));
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 3, done.output);
      assert.match(done.output, /Not confirmed: something of the project can still be on the seat host/, what);
      // Not even the old Cursor agent is archived, because the preview no longer fits.
      assert.deepEqual(f.events().filter(line => !line.startsWith("claude:")), ["seat host: look", deleted, "seat host: clear"], what);
      assert.deepEqual(readdirSync(join(f.launches, "demo")).sort(), ["claude1", "claude2", "codex", "cursor", "lock"]);
      assert.ok(JSON.parse(readFileSync(f.agentsFile, "utf8")).demo, what);
    }
    // Its Cursor agent is saved in the moment in which the old one is archived.
    const g = fixture(t);
    g.touch("saved-meanwhile", JSON.stringify({ demo: { cursor: session.otherCursor } }));
    assert.equal((await g.remove(...CONFIRM)).status, 3);
    assert.deepEqual(g.events().filter(line => !line.startsWith("claude:")).slice(-2), ["seat host: clear", archiveCursor]);
    assert.deepEqual(JSON.parse(readFileSync(g.agentsFile, "utf8")), { demo: { cursor: session.otherCursor } });
    assert.ok(existsSync(join(g.launches, "demo/claude1")));
    // The first launch of the new project, where the old one had left nothing.
    const f = fixture(t);
    rmSync(join(f.launches, "demo"), { recursive: true });
    writeFileSync(f.agentsFile, "{}");
    const state = await f.state();
    mkdirSync(join(f.launches, "demo"));
    writeFileSync(join(f.launches, "demo/claude1"), "session_new\n");
    assert.equal((await f.clear(...CONFIRM, ...state)).output, "changed\n");
    assert.equal(readFileSync(join(f.launches, "demo/claude1"), "utf8"), "session_new\n");
  });

  test("a confirmed run does exactly what the dry run showed, or nothing", async t => {
    const STOP = /The --shown code does not match the current plan\. Nothing was changed/;
    const changes = {
      "another Cursor agent is saved and registered": f => {
        writeFileSync(f.agentsFile, JSON.stringify({ demo: { cursor: session.otherCursor } }));
        f.board.other.agents = [];
        f.board.demo.agents[3] = f.agent("cursor", session.otherCursor);
        f.saveBoard();
      },
      "a start without a session ID was recorded": f => writeFileSync(join(f.launches, "demo/claude2"), "\n2026-04-04T10:30:00Z-0a1b2c3d\n", { flag: "a" }),
      "another session was started": f => writeFileSync(join(f.launches, "demo/claude2"), "session_later\n", { flag: "a" }),
      "a session works in another project now": f => { f.board.other.agents.push(f.agent("claude1", session.claude1)); f.saveBoard(); },
      "the seat host can't be reached any more": f => f.touch("down"),
    };
    for (const [what, change] of Object.entries(changes)) {
      const f = fixture(t, { demo: { status: "active" } });
      const code = await f.shown("--archive");
      change(f);
      const child = await f.remove("--archive", ...CONFIRM, ...code);
      assert.equal(child.status, 1, what);
      assert.match(child.output, STOP, what);
      assert.deepEqual(f.events(), ["seat host: look"], what);
    }
    // The other way round: the seat host is back, and nobody has seen what is there.
    const g = fixture(t);
    g.touch("down");
    const code = await g.shown();
    rmSync(g.at("down"));
    assert.match((await g.remove(...CONFIRM, ...code)).output, STOP);
    // The later command follows the same rule.
    delete g.board.demo;
    g.saveBoard();
    const later = await g.shown("--leftovers");
    changes["another session was started"](g);
    assert.match((await g.remove("--leftovers", ...CONFIRM, ...later)).output, STOP);
    assert.match((await g.remove("--leftovers", ...CONFIRM, ...code)).output, STOP);
    assert.ok(g.events().every(event => event === "seat host: look"));
    assert.ok(existsSync(join(g.launches, "demo/claude1")));
  });

  test("a Cursor agent that is also saved for another project stays, and nobody is told to archive it", async t => {
    const f = fixture(t);
    writeFileSync(f.agentsFile, JSON.stringify({ demo: { cursor: session.cursor }, "demo-2": { cursor: session.cursor } }));
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes(`  cursor: ${session.cursor}${bothAtDeletion}\n    Stays, because it's also the saved Cursor agent of another project.\n`), done.output);
    assert.doesNotMatch(done.output, /cursor\.com|Archived the Cursor/);
    // The same if that only became true while the project was deleted.
    const g = fixture(t);
    g.touch("before-clear", `echo '{"demo":{"cursor":"${session.cursor}"},"demo-2":{"cursor":"${session.cursor}"}}' > ${g.agentsFile}`);
    const late = await g.remove(...CONFIRM);
    assert.equal(late.status, 0, late.output);
    assert.ok(late.output.includes(`The Cursor agent ${session.cursor} stays, because it's also the saved Cursor agent of another project\n`), late.output);
    for (const h of [f, g]) {
      assert.deepEqual(h.events().filter(line => !line.startsWith("claude:")), ["seat host: look", deleted, "seat host: clear"]);
      assert.deepEqual(JSON.parse(readFileSync(h.agentsFile, "utf8")), { "demo-2": { cursor: session.cursor } });
    }
  });

  test("a session that starts to work in another project after the last look at the plan stays", async t => {
    const both = [{ agent_id: "codex", session_id: session.codex.toUpperCase() }, { agent_id: "cursor", session_id: session.cursor }, { agent_id: "claude1", session_id: session.claude1 }];
    const stays = (id, source = bothAtDeletion) => `: ${id}${source}\n    Stays, because it also works in the project other.\n`;
    for (const mode of ["delete", "--leftovers"]) {
      const f = fixture(t);
      const options = mode === "delete" ? [] : [mode];
      if (options.length) { delete f.board.demo; f.saveBoard(); }
      const code = await f.shown(...options);
      f.touch("next-agents-other", JSON.stringify(both));
      const done = await f.remove(...options, ...CONFIRM, ...code);
      assert.equal(done.status, 0, done.output);
      for (const id of [session.cursor, session.claude1, session.codex]) assert.ok(done.output.includes(stays(id, mode === "delete" ? bothAtDeletion : startedOnly)), done.output);
      assert.ok(done.output.includes(`Archived the Claude session ${session.claude1Old}\n`), done.output);
      assert.ok(done.output.includes(`claude1: ${session.claude1}${mode === "delete" ? bothAtDeletion : startedOnly}\n    Stays, because it also works in the project other.`));
      assert.doesNotMatch(done.output, new RegExp(`claude1: ${session.claude1} \\([^\\n]+\\)\\n    A person opens https://claude\\.ai/code/`));
      assert.doesNotMatch(done.output, /This command archives|cursor\.com/);
      assert.ok(!f.attempted() && !f.events().includes(archiveCursor));
      f.cleared();
    }
    // The other way round: what was confirmed to stay is never archived.
    const g = fixture(t, { other: { agents: both } });
    const code = await g.shown();
    g.touch("next-agents-other", "[]");
    const kept = await g.remove(...CONFIRM, ...code);
    assert.equal(kept.status, 0, kept.output);
    for (const id of [session.cursor, session.claude1, session.codex]) assert.ok(kept.output.includes(stays(id)), kept.output);
    assert.ok(!g.events().includes(archiveCursor));
    // The new project with the same ID took over the old sessions.
    const h = fixture(t);
    h.touch("reused");
    const reused = await h.remove(...CONFIRM);
    assert.ok(reused.output.includes(`claude1: ${session.claude1}${bothAtDeletion}\n    Stays, because it also works in the project demo.\n`), reused.output);
    // Nobody can tell, so nothing is archived, and the list says so.
    const k = fixture(t);
    k.touch("then-no-agents");
    const unknown = await k.remove(...CONFIRM);
    assert.equal(unknown.status, 0, unknown.output);
    assert.equal(unknown.output.split("Not archived: can't check now whether another project uses it too. Check that before anybody archives it.\n").length, 6);
    assert.doesNotMatch(unknown.output, /archives it (at|, if)|This command/);
    assert.ok(!k.attempted() && !k.events().includes(archiveCursor));
    k.cleared();
  });

  test("on this computer, a saved Cursor agent that nobody could look for is never reported as cleared", async t => {
    for (const file of [undefined, "missing.json"]) {
      const f = fixture(t, { seatHost: false });
      if (file) f.env.CURSOR_AGENTS_FILE = file; else delete f.env.CURSOR_AGENTS_FILE;
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 3, done.output);
      assert.ok(done.output.includes(`Not cleared: what the project left on this computer. To clear it: ${LATER}\n`), done.output);
      f.untouched();
      // With the right file, the rest works.
      f.env.CURSOR_AGENTS_FILE = f.agentsFile;
      assert.equal((await f.remove("--leftovers", ...CONFIRM)).status, 0);
      f.cleared();
    }
    // Without a sign of a Cursor agent, the project can be cleared, but the open question is named.
    const g = fixture(t, { seatHost: false });
    delete g.env.CURSOR_AGENTS_FILE;
    rmSync(join(g.launches, "demo/cursor"));
    const done = await g.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.match(done.output, /CURSOR_AGENTS_FILE isn't set, so nobody checked for a saved Cursor agent\./);
    assert.ok(done.output.includes("Cleared on this computer: its launch records.\n"), done.output);
  });

  test("--keep-leftovers never connects to the seat host, and no option combines with --leftovers", async t => {
    const f = fixture(t);
    const preview = await f.remove("--keep-leftovers");
    assert.equal(preview.status, 0, preview.output);
    assert.ok(preview.output.includes(`not checked, because of --keep-leftovers. To clear it after the deletion: ${LATER}\n`));
    for (const extra of [["--archive"], ["--keep-leftovers"], ["--directory", f.at("local")]]) assert.equal((await f.remove("--leftovers", ...extra, ...CONFIRM)).status, 2);
    const done = await f.remove("--keep-leftovers", ...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes(LATER));
    assert.deepEqual(f.events(), [deleted]);
    f.untouched();
  });

  test("a session that also works in another project stays, and one that the launcher doesn't know is marked", async t => {
    const f = fixture(t, { other: { agents: [{ agent_id: "claude1", session_id: session.claude1 }, { agent_id: "cursor", session_id: session.cursor.toUpperCase().replace("BC-", "bc-") }] } });
    f.board.demo.agents[1] = f.agent("claude2", "session_by_hand");
    f.board.demo.agents[2] = f.agent("codex", "private detail");
    f.saveBoard();
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    for (const id of [`claude1: ${session.claude1}`, `cursor: ${session.cursor}`]) {
      assert.ok(done.output.includes(`  ${id}${bothAtDeletion}\n    Stays, because it also works in the project other.\n`), done.output);
    }
    assert.ok(done.output.includes("  claude2: session_by_hand (on the board at deletion, no matching launch record)\n"));
    assert.ok(done.output.includes("Archived the Claude session session_by_hand\n"), done.output);
    assert.doesNotMatch(done.output, /claude1: .*claude\.ai\/code/);
    assert.ok(done.output.includes("  codex: registered without a usable session ID\n    A person looks for it"));
    assert.deepEqual(f.events().filter(line => !line.startsWith("claude:")), ["seat host: look", deleted, "seat host: clear"]);
    f.cleared();
    // If another project's agents can't be read, nobody knows which sessions have to stay.
    for (const status of ["500", "200"]) {
      const g = fixture(t);
      g.touch("no-agents-other", status);
      const child = await g.remove(...CONFIRM);
      assert.equal(child.status, 1);
      assert.match(child.output, /agent list|\/agents failed/);
      assert.ok(!g.events().includes(deleted));
      g.untouched();
    }
  });

  test("the server checks the entire batch and the pre-deletion registrations before acting", async t => {
    const f = fixture(t);
    const other = randomUUID();
    const file = join(f.launches, "demo/codex");
    writeFileSync(file, `${other}\n${session.codex}\n`);
    assert.equal((await f.clear("--archive-codex", session.codex)).output, "invalid_options\n");
    const state = await f.state();
    const extra = randomUUID();
    assert.equal((await f.clear(...CONFIRM, ...state, "--archive-codex", other, "--archive-codex", extra)).output, "changed\n");
    assert.equal((await f.clear(...CONFIRM, ...state, "--registered", "codex=" + extra, "--archive-codex", extra)).output, "changed\n");
    const code = await f.shown();
    writeFileSync(file, `${session.codex}\n${other}`);
    assert.equal((await f.remove(...CONFIRM, ...code)).status, 1);
    assert.ok(!f.attempted());
    const changed = await f.remove(...CONFIRM);
    assert.equal(changed.status, 0);
    assert.ok(!changed.output.includes(other));
    assert.ok(f.attempted());

    const g = fixture(t);
    delete g.board.demo;
    g.saveBoard();
    writeFileSync(join(g.home, "scenario"), "wrong");
    const result = await g.remove("--leftovers", ...CONFIRM);
    assert.ok(result.output.includes(`Codex archive not confirmed. Codex 0.180.0 did not confirm the thread when it closed. A person has to check https://chatgpt.com/local/${session.codex}`), result.output);
    assert.equal(readFileSync(join(g.home, "calls"), "utf8"), (session.codex + "\n").repeat(2));
    assert.doesNotMatch(result.output, /Archived the Codex/);
    g.cleared();
  });

  for (const gone of [false, true]) {
    test(`replacement and original sessions are handled once when the old sessions are ${gone ? "gone" : "live"}`, async t => {
      const f = fixture(t);
      const thread = randomUUID(), cursor = "bc-" + randomUUID();
      f.board.demo.agents[2] = f.agent("codex", thread);
      f.board.demo.agents[3] = f.agent("cursor", cursor);
      f.board.demo.agents[0].title = "renamed";
      f.saveBoard();
      writeFileSync(join(f.home, "scenario"), "normal");
      if (gone) {
        writeFileSync(join(f.home, "gone-" + session.codex), "");
        f.touch("gone-" + session.cursor);
      }
      const preview = await f.remove();
      for (const id of [thread, cursor]) assert.ok(preview.output.includes(id + boardOnly));
      for (const id of [session.codex, session.cursor]) assert.ok(preview.output.includes(id + startedOnly));
      assert.doesNotMatch(preview.output, /title|renamed/);
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 0, done.output);
      for (const [label, current, old] of [["Codex thread", thread, session.codex], ["Cursor agent", cursor, session.cursor]]) {
        assert.ok(done.output.includes(`Archived the ${label} ${current}`), done.output);
        assert.ok(done.output.includes(gone ? `The ${label} ${old} is already gone` : `Archived the ${label} ${old}`), done.output);
      }
      assert.deepEqual(f.events().filter(line => line.startsWith("cursor:")), [`cursor: POST /v1/agents/${cursor}/archive`, archiveCursor]);
      assert.deepEqual(readFileSync(join(f.home, "calls"), "utf8").trim().split("\n"),
        [thread, thread, session.codex, ...(gone ? [] : [session.codex])]);
      f.cleared();
    });
  }

  test("historical IDs are deduplicated and shared replacements stay", async t => {
    const f = fixture(t);
    const oldThread = randomUUID(), oldCursor = "bc-" + randomUUID();
    writeFileSync(join(f.launches, "demo/codex"), `${oldThread}\n${oldThread.toUpperCase()}\n${session.codex}\n`);
    writeFileSync(join(f.launches, "demo/cursor"), `${oldCursor}\n${session.cursor}\n`);
    writeFileSync(join(f.launches, "demo-2/cursor"), oldCursor + "\n");
    writeFileSync(join(f.home, "scenario"), "already");
    f.board.demo.agents[3] = f.agent("cursor", session.otherCursor);
    f.saveBoard();
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes(oldCursor + startedOnly + "\n    Stays, because it's also in another project's launch records."));
    assert.ok(done.output.includes(session.otherCursor + " (on the board at deletion, no matching launch record)\n    Stays"));
    assert.deepEqual(f.events().filter(line => line.startsWith("cursor:")), [archiveCursor]);
    assert.deepEqual(readFileSync(join(f.home, "calls"), "utf8").trim().split("\n"), [session.codex, oldThread]);
  });

  test("the board alone can supply approved IDs, even without any records to clear", async t => {
    const f = fixture(t);
    rmSync(join(f.launches, "demo"), { recursive: true });
    writeFileSync(f.agentsFile, "{}");
    writeFileSync(join(f.home, "scenario"), "already");
    const code = await f.shown();
    f.board.demo.agents[0].title = "changed after approval";
    f.saveBoard();
    const done = await f.remove(...CONFIRM, ...code);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes("Archived the Codex thread " + session.codex), done.output);
    assert.ok(done.output.includes("Archived the Cursor agent " + session.cursor));
    assert.doesNotMatch(done.output, /Cleared on|title/);
  });

  test("a complete start with no ID leaves unrelated sessions eligible, but a cut-off line is unknown", async t => {
    const f = fixture(t);
    const marker = "\n2026-04-03T10:30:00Z-0a1b2c3d";
    for (const name of ["codex", "cursor"]) writeFileSync(join(f.launches, "demo-2", name), marker + "\n");
    writeFileSync(join(f.home, "scenario"), "later");
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes("Archived the Codex thread " + session.codex));
    assert.ok(done.output.includes("Archived the Cursor agent " + session.cursor));

    const g = fixture(t);
    for (const name of ["codex", "cursor"]) writeFileSync(join(g.launches, "demo-2", name), marker);
    const held = await g.remove(...CONFIRM);
    assert.equal(held.status, 0, held.output);
    assert.equal(held.output.split("Not archived: can't check now").length, 3);
    assert.ok(!g.attempted() && !g.events().includes(archiveCursor));
  });

  test("a Cursor 404 is ambiguous only when the agent has no matching launch record", async t => {
    const f = fixture(t);
    const replacement = "bc-" + randomUUID();
    f.board.demo.agents[3] = f.agent("cursor", replacement);
    f.saveBoard();
    f.touch("cursor-status", "404");
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.ok(done.output.includes(`The Cursor agent ${replacement} is already gone, or in another account.`));
    assert.ok(done.output.includes(`The Cursor agent ${session.cursor} is already gone\n`));
  });

  test("the report explains unexpected screens and unsupported versions without forwarding CLI output", async t => {
    for (const [scenario, reason] of [
      ["changed", "Codex 0.181.0 shows a screen the script doesn't recognize."],
      ["verify", "Codex 0.180.0 still showed the thread as active afterwards."],
      ["no-close", "Codex 0.180.0 did not confirm the thread when it closed."],
      ["crash", "Codex 0.180.0 closed before the script was done."],
      ["old", "Codex 0.99.9 is older than 0.180.0."],
      ["invalid", "The Codex CLI version could not be read."],
    ]) {
      const f = fixture(t);
      writeFileSync(join(f.home, "scenario"), scenario);
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 0, done.output);
      assert.ok(done.output.includes(`Codex archive not confirmed. ${reason} A person has to check https://chatgpt.com/local/${session.codex}`), done.output);
      assert.doesNotMatch(done.output, /Archived the Codex thread/);
      assert.equal(existsSync(join(f.home, "calls")), !["old", "invalid"].includes(scenario));
    }
  });

  test("a Claude session that another project starts to use after the preview stays, and nobody is told to archive it", async t => {
    for (const [when, change] of [
      ["launch", f => `printf '%s\\n' ${session.claude1} >> ${join(f.launches, "demo-2/claude1")}`],
      ["unknown", f => `printf 'partial' >> ${join(f.launches, "demo-2/claude1")}`],
    ]) {
      const f = fixture(t);
      f.touch("before-clear", change(f));
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 0, done.output);
      assert.ok(!f.events().some(line => line.startsWith("claude:") && line.split(" ").includes(session.claude1)), f.events().join("\n"));
      assert.doesNotMatch(done.output, new RegExp(`Claude archive not confirmed\\. A person opens https://claude\\.ai/code/${session.claude1} and`));
      if (when === "launch") {
        assert.ok(done.output.includes(`The Claude session ${session.claude1} stays, because it's also in another project's launch records.\n`), done.output);
      } else {
        assert.ok(done.output.includes(`The Claude session ${session.claude1} was not archived. Check for other projects before archiving at https://claude.ai/code/${session.claude1}\n`), done.output);
      }
      f.cleared();
    }
  });

  test("a session that another project records during the wait is not asked or archived again", async t => {
    const f = fixture(t);
    f.touch("claude-share-" + session.claude1, join(f.launches, "demo-2/claude1"));
    const done = await f.remove(...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.equal(f.events().filter(line => line.startsWith("claude:") && line.split(" ").includes(session.claude1)).length, 1, f.events().join("\n"));
    assert.ok(done.output.includes(`The Claude session ${session.claude1} stays, because it's also in another project's launch records.\n`), done.output);
    assert.doesNotMatch(done.output, new RegExp(`Claude archive not confirmed\\. A person opens https://claude\\.ai/code/${session.claude1} and`));
    f.cleared();

    const g = fixture(t);
    g.touch("claude-share-codex");
    writeFileSync(join(g.home, "scenario"), "already");
    const late = await g.remove(...CONFIRM);
    assert.equal(late.status, 0, late.output);
    assert.ok(!g.attempted(), "Codex was opened after another project recorded the thread");
    assert.ok(late.output.includes(`The Codex thread ${session.codex} stays, because it's also in another project's launch records.\n`), late.output);
    assert.match(readFileSync(join(g.launches, "demo-2/codex"), "utf8"), new RegExp(session.codex));
    assert.ok(!existsSync(join(g.launches, "demo")));
  });

  test("another project's Codex launch record blocks archiving, even after the preview", async t => {
    for (const when of ["before", "during", "unreadable"]) {
      const f = fixture(t);
      const file = join(f.launches, "demo-2/codex");
      if (when === "before") writeFileSync(file, session.codex.toUpperCase() + "\n");
      if (when === "during") f.touch("before-clear", `echo ${session.codex} > ${file}`);
      if (when === "unreadable") mkdirSync(file);
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 0, done.output);
      assert.match(done.output, when === "unreadable" ? /can't check now/ : /also in another project's launch records/);
      assert.ok(!f.attempted());
    }
  });

  test("a Cursor agent that can't be archived is named for a person, and one that is gone is fine", async t => {
    for (const status of ["500", "401", "404"]) {
      const f = fixture(t);
      f.touch("cursor-status", status);
      const done = await f.remove(...CONFIRM);
      assert.equal(done.status, 0, done.output);
      const text = status === "404" ? `The Cursor agent ${session.cursor} is already gone` : `Could not archive the Cursor agent ${session.cursor}. The archive request failed. A person archives it`;
      assert.doesNotMatch(done.output, /This command archives it/);
      assert.ok(done.output.includes(text), done.output);
      f.cleared();
    }
  });

  test("while a launch is running, nothing is deleted or cleared", async t => {
    const f = fixture(t);
    const holder = spawn("/usr/bin/flock", [join(f.launches, "demo/lock"), "/usr/bin/sleep", "60"], { stdio: "ignore", detached: true });
    t.after(() => { try { process.kill(-holder.pid); } catch {} });
    let answer;
    for (const end = Date.now() + 10_000; !(answer = await f.clear()).output.includes('"running":true');) assert.ok(Date.now() < end, answer.output);
    for (const options of [[], CONFIRM]) {
      const child = await f.remove(...options);
      assert.equal(child.status, 1, child.output);
      assert.match(child.output, /A launch for this project is still running/);
    }
    delete f.board.demo;
    f.saveBoard();
    assert.equal((await f.remove("--leftovers", ...CONFIRM)).status, 1);
    const direct = await f.clear(...CONFIRM, ...await f.state());
    assert.equal(direct.output, "launch_running\n");
    assert.ok(!f.events().includes(deleted) && !f.events().includes("seat host: clear"));
    f.untouched();
  });

  test("an answer of the seat host that isn't what it should be is never shown or used", async t => {
    const good = { records: true, sessions: [["claude1", "session_a"]], saved: true, checks: { session_a: "free" }, running: false, state: "0".repeat(64) };
    for (const bad of ["", "[]", "null", "private detail", ...[{ records: 1 }, { sessions: [["claude1", "private detail"]] }, { sessions: [["cos", "session_a"]] },
      { sessions: [["constructor", "session_a"]] }, { sessions: null }, { checks: {} }, { running: undefined }, { checks: { session_a: "private detail" } }, { state: "--private detail" }, { state: undefined }].map(change => JSON.stringify({ ...good, ...change }))]) {
      const f = fixture(t);
      f.touch("answer", bad);
      const child = await f.remove();
      assert.equal(child.status, 0, child.output);
      assert.match(child.output, /Left on the seat host: can't be read now/, bad);
    }
  });

  test("swarm-clear keeps unknown files, shared Cursor agents and other projects, and checks its options", async t => {
    const f = fixture(t);
    // Not the agent that the person has seen.
    assert.equal((await f.clear(...CONFIRM, ...await f.state(), "--archive-cursor", session.otherCursor)).output, "changed\n");
    f.untouched();
    // The agent also belongs to another project since then.
    writeFileSync(f.agentsFile, JSON.stringify({ demo: { cursor: session.cursor }, "demo-2": { cursor: session.cursor } }));
    const both = await f.clear(...CONFIRM, ...await f.state(), "--archive-cursor", session.cursor);
    assert.deepEqual(JSON.parse(both.output), { cleared: true, results: { [session.cursor]: "saved" } });
    assert.deepEqual(JSON.parse(readFileSync(f.agentsFile, "utf8")), { "demo-2": { cursor: session.cursor } });
    assert.deepEqual(f.events(), []);
    const state = await f.state();
    for (const options of [["--confirm", "demo-2", ...state], CONFIRM, ["--archive-cursor", session.cursor], [...CONFIRM, ...state, "--archive-cursor", "../other"], ["--unknown"]]) {
      assert.equal((await f.clear(...options)).status, 1, options.join(" "));
    }
    const g = fixture(t);
    writeFileSync(join(g.launches, "demo/notes"), "keep");
    const child = await g.clear(...CONFIRM, ...await g.state());
    assert.equal(child.status, 1, child.output);
    assert.deepEqual(readdirSync(join(g.launches, "demo")), ["notes"]);
    // A damaged file is never replaced, because it also holds the other projects.
    const h = fixture(t);
    writeFileSync(h.agentsFile, '{"demo-2":');
    for (const options of [[], [...CONFIRM, ...state]]) assert.equal((await h.clear(...options)).status, 1);
    assert.equal(readFileSync(h.agentsFile, "utf8"), '{"demo-2":');
    assert.ok(existsSync(join(h.launches, "demo/claude1")));
  });

  test("a poller that reads while several projects are cleared always sees a whole file", async t => {
    const f = fixture(t);
    const projects = Array.from({ length: 8 }, (_, i) => "gone-" + i);
    const kept = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => ["kept-" + i, { cursor: session.otherCursor }]));
    writeFileSync(f.agentsFile, JSON.stringify({ ...kept, ...Object.fromEntries(projects.map(name => [name, { cursor: session.cursor }])) }));
    const states = await Promise.all(projects.map(name => new Promise((done, failed) => {
      execFile(process.execPath, [resolve("scripts/swarm-clear.mjs"), "--project-id", name, "--cursor-agents-file", f.agentsFile],
        { env: { ...f.env, HOME: f.at("server") } }, (error, stdout) => error ? failed(error) : done(JSON.parse(stdout).state));
    })));
    const before = readFileSync(f.agentsFile, "utf8");
    const old = openSync(f.agentsFile);
    t.after(() => closeSync(old));
    let open = true, reads = 0;
    const clears = Promise.all(projects.map((name, i) => new Promise(done => {
      execFile(process.execPath, [resolve("scripts/swarm-clear.mjs"), "--project-id", name, "--confirm", name, "--state", states[i], "--cursor-agents-file", f.agentsFile],
        { env: { ...f.env, HOME: f.at("server") } }, error => done(error));
    }))).finally(() => { open = false; });
    while (open) {
      const now = JSON.parse(readFileSync(f.agentsFile, "utf8"));
      assert.equal(now["kept-1999"].cursor, session.otherCursor);
      reads++;
      await new Promise(setImmediate);
    }
    assert.deepEqual(await clears, projects.map(() => null));
    assert.ok(reads > 10);
    // Always a new file in place of the old one, never a change in the old one.
    assert.equal(readFileSync(old, "utf8"), before);
    assert.deepEqual(JSON.parse(readFileSync(f.agentsFile, "utf8")), kept);
  });
});

// A private PATH and HOME. Every byte written to any resumed terminal goes in keys.
const standIn = String.raw`#!/usr/bin/python3
import os, select, sys, time, tty
from pathlib import Path

case = Path("scenario").read_text()
if sys.argv[1:] == ["--version"]:
    versions = {"later": "0.181.0", "changed": "0.181.0", "major": "1.0.0", "old": "0.99.9",
                "invalid": "0.181.0 private detail"}
    print("codex-cli " + versions.get(case, "0.180.0"))
    sys.exit()
assert sys.argv[1:3] == ["resume", "--cloud"] and len(sys.argv) == 4
thread = sys.argv[3]
with open("calls", "a") as calls:
    calls.write(thread + "\n")
if Path("gone-" + thread).exists() or case == "missing-other":
    print("Error: thread not found: " + (thread if case != "missing-other" else "another"))
    sys.exit(1)
again = Path("calls").read_text().splitlines().count(thread) == 2
if case == "patient":
    time.sleep(7.5)
tty.setraw(0)
log = open("keys", "ab", buffering=0)

def paint(lines):
    os.write(1, ("\033[2J\033[H" + "\r\n".join(lines)).encode())

def key():
    data = os.read(0, 1)
    log.write(data)
    return data

def stop():
    while key() != b"\x03":
        pass
    sys.exit()

idle = "\033]7501;state=idle\007"
prompt = "› Ask Codex to do anything"
bar = "GPT-6.3 Astra high · /workspace" + {"untitled": "", "folder": "/other"}.get(case, " · Its title")
if case == "home":
    bar = "GPT-6.3 Astra high · ~"
if case == "slow":
    paint(["loading Resuming session…", prompt, bar])
    if select.select([0], [], [], 0.35)[0]:
        key()
        sys.exit(2)
if again or case == "already":
    if case == "verify" or Path("interrupted").exists():
        paint([idle, "This thread was archived", prompt, bar])
        stop()
    paint([idle + "Session ID: " + thread, "This thread was archived       u to unarchive",
           "Press U to unarchive this thread and continue here.",
           "u unarchive   ←/esc command center   ^c/q exit   ^t transcript"])
    if key() != b"\x03":
        sys.exit(3)
    if case != "no-close":
        os.write(1, b"\033[?2004l")
    if case != "missing":
        print("\r\nSession ID: " + (thread[:-1] + "9" if case == "wrong" else thread), flush=True)
    sys.exit()

if case == "load":
    paint(["Session ID: " + thread, prompt, bar])
    stop()
frames = [
    [idle, "History", prompt, bar],
    ["› /archive  archive this session", "› /archive"],
    ["Archive this session?", "Are you sure? This will archive the current session",
     "› 1. No, don't archive   Return to the current session",
     "  2. Yes, archive       Archive this session now", "enter select · esc back"],
    None,
    ["Command Center", "› A different thread", "\033[6n"],
]
for step, frame, keys in zip(["ready", "menu", "no", "yes", "overview"], frames,
                              [b"/archive", b"\r", b"\033[B", b"\r", b"\x03"]):
    if case in ("silent", "unreadable") and step == "menu":
        if case == "unreadable":
            os.write(1, b"\033[?1H")
        stop()
    if case == "changed" and step == "no":
        paint(["Different question, private detail", *frame[1:]])
        stop()
    if case == step:
        paint(["No result"] if step == "overview" else [*(frame or frames[2]), "Unknown dialog"])
        stop()
    if case == "early" and step == "menu":
        paint(["Command Center", *frame, "\033[6n"])
        stop()
    if step == "overview":
        # The thread is archived only after a moment. A key before that interrupts it, also an answer to a late question.
        paint(frame)
        time.sleep(0.3)
        os.write(1, b"\033[6n")
        if select.select([0], [], [], 1.7)[0]:
            Path("interrupted").touch()
        if case == "crash":
            sys.exit(1)
    elif frame:
        paint(frame)
    else:
        # Only the selected markers change. Split the cursor move between writes.
        os.write(1, b"\033[3;1H \033[4;")
        time.sleep(0.01)
        os.write(1, "1H›".encode())
    for byte in keys:
        if key() != bytes([byte]):
            sys.exit(4)
if case in ("asks", "patient"):
    time.sleep(3)
if case == "stays":
    time.sleep(30)
`;

// "patient" is slow at every step, but never too slow for one. In all, it takes more than 20 seconds.
describe("Codex archive with a stand-in terminal", { concurrency: 8 }, () => {
  test("both passes at their slowest fit into the time for one thread", () => {
    const script = readFileSync("scripts/archive-codex-cloud.py", "utf8");
    const [answer, settle, leave, version] = [/^ANSWER = (\d+)$/m, /^SETTLE = (\d+)$/m, /^LEAVE = (\d+)$/m, /timeout=(\d+), check=True/]
      .map(pattern => Number(script.match(pattern)[1]));
    const outer = [["scripts/swarm-clear.mjs", /maxBuffer: 256, timeout: (\d+)_000/], ["scripts/swarm-delete.sh", /"--archive-codex" \? (\d+) :/]]
      .map(([file, pattern]) => Number(readFileSync(file, "utf8").match(pattern)[1]));
    assert.ok(version + answer + settle + leave + answer + leave < Math.min(...outer));
    assert.equal(outer[0], outer[1]);
  });

  const action = "/archive\r\x1b[B\r", quit = "\x03";
  const [screen, closed, exit] = ["screen", "closed", "exit"].map(reason => reason + " 0.180.0\n");
  for (const [scenario, expected, success = false, diagnostic = ""] of [
    ["normal", action + quit + quit, true], ["slow", action + quit + quit, true], ["already", quit, true],
    ["later", action + quit + quit, true], ["major", action + quit + quit, true],
    ["old", "", false, "old 0.99.9\n"], ["invalid", "", false, "version\n"],
    ["changed", "/archive\r" + quit, false, "screen 0.181.0\n"],
    ["silent", "/archive" + quit, false, "timeout 0.180.0\n"], ["unreadable", "/archive" + quit, false, screen],
    ["missing-other", "", false, closed], ["load", quit, false, screen], ["ready", quit, false, screen],
    ["menu", "/archive" + quit, false, screen], ["early", "/archive" + quit, false, screen],
    ["no", "/archive\r" + quit, false, screen], ["yes", "/archive\r\x1b[B" + quit, false, screen],
    ["overview", action + quit, false, screen],
    ["untitled", action + quit + quit, true], ["folder", quit, false, screen], ["home", quit, false, screen],
    ["asks", action + quit + quit, true], ["patient", action + quit + quit, true], ["stays", action + quit, false, exit], ["crash", action, false, closed],
    ["wrong", action + quit + quit, false, exit], ["missing", action + quit + quit, false, exit],
    ["no-close", action + quit + quit, false, exit], ["verify", action + quit + quit, false, "active 0.180.0\n"],
  ]) {
    test(scenario, async t => {
      const dir = mkdtempSync(join(tmpdir(), "terminal-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(join(dir, "scenario"), scenario);
      writeFileSync(join(dir, "codex"), standIn, { mode: 0o700 });
      const result = await new Promise(done => execFile("/usr/bin/python3",
        ["-B", resolve("scripts/archive-codex-cloud.py"), session.codex],
        { cwd: dir, env: { PATH: dir, HOME: dir }, timeout: 40000 }, (error, stdout, stderr) =>
          done({ code: error?.code ?? 0, stdout, stderr })));
      const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
      assert.equal(read("keys"), expected);
      assert.equal(read("calls"), (session.codex + "\n").repeat(Math.max(1, expected.split(quit).length - 1) * !["old", "invalid"].includes(scenario)));
      assert.deepEqual(result, { code: success ? 0 : 1, stdout: diagnostic, stderr: "" });
    });
  }
});
