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
  for (const folder of ["bin", "home", "server", "tmp", "etc", "var/zone-a", "local/sample"]) mkdirSync(at(folder), { recursive: true });
  for (const name of ["bash", "env", "dirname", "flock", "cat"]) symlinkSync("/usr/bin/" + name, at("bin", name));
  symlinkSync(process.execPath, at("bin/node"));
  const stub = (name, script) => writeFileSync(at("bin", name), "#!/usr/bin/bash\nset -eu\n" + script, { mode: 0o700 });
  const log = at("events");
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
            EnvironmentFile=/etc/agent-board/zone-a.env|PrivateTmp=yes|RuntimeMaxSec=60|WorkingDirectory=/opt/agent-board) ;;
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
    ...(!seatHost && { CURSOR_AGENTS_FILE: "var/zone-a/cursor-agents.json", CURSOR_API_KEY: key }),
  };
  const run = (program, args, extra = {}) => new Promise(done => {
    execFile(program, args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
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
  return { at, board, saveBoard, remove, shown, clear, state, events, untouched, cleared, touch, launches, agentsFile, agent, env };
}

const archiveCursor = `cursor: POST /v1/agents/${session.cursor}/archive`;
const deleted = "board: DELETE /api/projects/demo";

describe("swarm-delete and what a project leaves behind", { concurrency: 4, timeout: 90_000 }, () => {
  for (const seatHost of [true, false]) {
    test(`a deletion shows and then clears what is left on ${seatHost ? "the seat host" : "this computer"}`, async t => {
      const f = fixture(t, { seatHost, demo: { status: "active" } });
      const place = seatHost ? "the seat host" : "this computer";
      const look = seatHost ? ["seat host: look"] : [], clear = seatHost ? ["seat host: clear"] : [];
      // With a folder, the command changes into it, and relative paths still have to fit.
      const preview = await f.remove("--archive", "--directory", f.at("local"));
      assert.equal(preview.status, 0, preview.output);
      for (const [seat, id] of [["claude1", session.claude1], ["claude1", session.claude1Old], ["claude2", session.claude2]]) {
        assert.ok(preview.output.includes(`  ${seat}: ${id}\n    An agent or a person with the same Claude account archives it, if its title is "demo ${seat}". Otherwise, ask first.\n`), preview.output);
      }
      assert.ok(preview.output.includes(`  codex: ${session.codex}\n    A person archives it at https://chatgpt.com/local/${session.codex}\n`));
      assert.ok(preview.output.includes(`  cursor: ${session.cursor}\n    This command archives it.\n`));
      assert.ok(preview.output.includes(`Left on ${place}: its launch records and its saved Cursor agent. Would be cleared after the deletion.\n`));
      assert.doesNotMatch(preview.output, /cos:|not started by|session_other/);
      assert.deepEqual(f.events(), look);
      f.untouched();

      const done = await f.remove("--archive", "--directory", f.at("local"), ...CONFIRM);
      assert.equal(done.status, 0, done.output);
      assert.doesNotMatch(done.output, /This command archives it/);
      assert.ok(done.output.includes(`Cleared on ${place}: its launch records and its saved Cursor agent.\nArchived the Cursor agent ${session.cursor}\n`), done.output);
      for (const id of [session.claude1, session.claude1Old, session.claude2, session.codex]) assert.ok(done.output.includes(id));
      // Nothing is archived or cleared before the board has confirmed the deletion.
      assert.deepEqual(f.events().slice(look.length), [...look, "board: POST /api/projects/demo/archive", deleted, ...clear, archiveCursor]);
      f.cleared();

      // Once more, by both ways. Nothing is left, so nothing happens.
      const count = f.events().length;
      const again = await f.remove("--leftovers", ...CONFIRM);
      assert.equal(again.status, 0, again.output);
      assert.doesNotMatch(again.output, /Sessions\s+\(none\)/);
      assert.match(again.output, /Check the list printed at deletion for Claude and Codex sessions/);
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
    assert.ok(preview.output.includes(`  cursor: ${session.cursor}\n    A person archives it at https://cursor.com/agents, if no other project uses it\n`));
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
    assert.equal(f.events().at(-1), archiveCursor);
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
      f.untouched();
      // The project is still there, so the later command refuses without asking the seat host.
      const later = await f.remove("--leftovers", ...CONFIRM);
      assert.equal(later.status, 1);
      assert.match(later.output, /still on the board, or its ID is used again\. Nothing was changed/);
      assert.deepEqual(f.events(), ["seat host: look", deleted]);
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
      assert.deepEqual(f.events(), ["seat host: look", deleted, "seat host: clear"], what);
      assert.deepEqual(readdirSync(join(f.launches, "demo")).sort(), ["claude1", "claude2", "codex", "cursor", "lock"]);
      assert.ok(JSON.parse(readFileSync(f.agentsFile, "utf8")).demo, what);
    }
    // Its Cursor agent is saved in the moment in which the old one is archived.
    const g = fixture(t);
    g.touch("saved-meanwhile", JSON.stringify({ demo: { cursor: session.otherCursor } }));
    assert.equal((await g.remove(...CONFIRM)).status, 3);
    assert.deepEqual(g.events().slice(-2), ["seat host: clear", archiveCursor]);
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
    assert.ok(done.output.includes(`  cursor: ${session.cursor}\n    Stays, because it's also the saved Cursor agent of another project.\n`), done.output);
    assert.doesNotMatch(done.output, /cursor\.com|Archived the/);
    // The same if that only became true while the project was deleted.
    const g = fixture(t);
    g.touch("before-clear", `echo '{"demo":{"cursor":"${session.cursor}"},"demo-2":{"cursor":"${session.cursor}"}}' > ${g.agentsFile}`);
    const late = await g.remove(...CONFIRM);
    assert.equal(late.status, 0, late.output);
    assert.ok(late.output.includes(`The Cursor agent ${session.cursor} stays, because it's also the saved Cursor agent of another project\n`), late.output);
    for (const h of [f, g]) {
      assert.deepEqual(h.events(), ["seat host: look", deleted, "seat host: clear"]);
      assert.deepEqual(JSON.parse(readFileSync(h.agentsFile, "utf8")), { "demo-2": { cursor: session.cursor } });
    }
  });

  test("a session that starts to work in another project after the last look at the plan stays", async t => {
    const both = [{ agent_id: "cursor", session_id: session.cursor }, { agent_id: "claude1", session_id: session.claude1 }];
    const stays = id => `: ${id}\n    Stays, because it also works in the project other.\n`;
    for (const mode of ["delete", "--leftovers"]) {
      const f = fixture(t);
      const options = mode === "delete" ? [] : [mode];
      if (options.length) { delete f.board.demo; f.saveBoard(); }
      const code = await f.shown(...options);
      f.touch("next-agents-other", JSON.stringify(both));
      const done = await f.remove(...options, ...CONFIRM, ...code);
      assert.equal(done.status, 0, done.output);
      for (const id of [session.cursor, session.claude1]) assert.ok(done.output.includes(stays(id)), done.output);
      assert.ok(done.output.includes(`claude1: ${session.claude1Old}\n    An agent or a person`));
      assert.doesNotMatch(done.output, /This command archives|cursor\.com/);
      assert.ok(!f.events().includes(archiveCursor));
      f.cleared();
    }
    // The other way round: what was confirmed to stay is never archived.
    const g = fixture(t, { other: { agents: both } });
    const code = await g.shown();
    g.touch("next-agents-other", "[]");
    const kept = await g.remove(...CONFIRM, ...code);
    assert.equal(kept.status, 0, kept.output);
    for (const id of [session.cursor, session.claude1]) assert.ok(kept.output.includes(stays(id)), kept.output);
    assert.ok(!g.events().includes(archiveCursor));
    // The new project with the same ID took over the old sessions.
    const h = fixture(t);
    h.touch("reused");
    const reused = await h.remove(...CONFIRM);
    assert.ok(reused.output.includes(`claude1: ${session.claude1}\n    Stays, because it also works in the project demo.\n`), reused.output);
    // Nobody can tell, so nothing is archived, and the list says so.
    const k = fixture(t);
    k.touch("then-no-agents");
    const unknown = await k.remove(...CONFIRM);
    assert.equal(unknown.status, 0, unknown.output);
    assert.equal(unknown.output.split("Not archived: can't check now whether another project uses it too. Check that before anybody archives it.\n").length, 6);
    assert.doesNotMatch(unknown.output, /archives it (at|, if)|This command/);
    assert.ok(!k.events().includes(archiveCursor));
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
      assert.ok(done.output.includes(`  ${id}\n    Stays, because it also works in the project other.\n`), done.output);
    }
    assert.ok(done.output.includes("  claude2: session_by_hand (not started by the launch command)\n    An agent or a person"));
    assert.ok(done.output.includes("  codex: registered without a usable session ID\n    A person looks for it"));
    assert.deepEqual(f.events(), ["seat host: look", deleted, "seat host: clear"]);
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
    const good = { records: true, sessions: [["claude1", "session_a"]], saved: true, cursor: session.cursor, shared: false, running: false, state: "0".repeat(64) };
    for (const bad of ["", "[]", "null", "private detail", ...[{ records: 1 }, { sessions: [["claude1", "private detail"]] }, { sessions: [["cos", "session_a"]] },
      { sessions: [["constructor", "session_a"]] }, { sessions: null }, { cursor: "private detail" }, { running: undefined }, { shared: 1 }, { state: "--private detail" }, { state: undefined }].map(change => JSON.stringify({ ...good, ...change }))]) {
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
    assert.equal(both.output, '{"cleared":true,"archived":"shared"}\n');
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
