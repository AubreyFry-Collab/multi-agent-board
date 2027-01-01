import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const SEATS = ["claude1", "claude2", "codex", "cursor"];

// Stand-ins for the vendors, SSH, sudo, systemd-run and the board. Git, flock, tmux and the scripts are real.
// Two machines: the caller's (home/) and the seat host's (server/). Tokens differ, so a leak is visible.
function fixture(t, { seatHost = true, board = {}, files = {}, config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (...path) => join(dir, ...path);
  for (const folder of ["bin", "home", "server", "tmp", "zones", "etc", "first", "second", "var/zone-a"]) mkdirSync(at(folder), { recursive: true });
  for (const name of ["bash", "tmux", "dirname", "mkdir", "mktemp", "flock", "cat", "rm", "sync", "cksum", "timeout", "git", "env"]) {
    // Some computers have tmux in another folder.
    const system = "/usr/bin/" + name;
    const path = name === "tmux" && !existsSync(system) ? process.env.PATH.split(":").map(dir => join(dir, name)).find(existsSync) : system;
    symlinkSync(path ?? system, at("bin", name));
  }
  symlinkSync(process.execPath, at("bin/node"));
  const stub = (name, script) => {
    rmSync(at("bin", name), { force: true }); // It can be a link to the real tool, which must stay as it is.
    writeFileSync(at("bin", name), "#!/usr/bin/bash\nset -eu\n" + script, { mode: 0o700 });
  };
  const log = at("events");
  // Short, except for the 20 seconds that Claude's screen stays open after it ends.
  stub("sleep", `[[ $1 == 20 ]] || exec /usr/bin/sleep 0.05; exec /usr/bin/sleep 20`);
  // Each launch gets a new ID. The message with the ID makes the agent register.
  const common = `
    [[ ! -v TOKEN_ADMIN && ! -v TOKEN_COS && ! -v GH_TOKEN && ! -v CURSOR_API_KEY && ! -v TOKEN_POLLER && ! -v TOKEN_VIEWER ]] || echo "token leak in $0" >> ${log}
    register() { [[ -e ${at("silent-")}$1 ]] || printf '%s %s\\n' "$1" "$2" >> ${at("registered")}; }
    number() { local count; count=$(grep -c "^start $1$" ${log}); echo "$count"; }
  `;
  symlinkSync("/usr/bin/grep", at("bin/grep"));
  // A vendor's program can stay behind, so it must not keep the launch lock.
  const noLock = `[[ ! -e /proc/$$/fd/9 ]] || echo "lock kept by $0" >> ${log}\n`;
  stub("claude", `${common}${noLock}
    if [[ -v TMUX ]]; then IFS=, read -r _ server _ <<< "$TMUX"; [[ ! -e /proc/$server/fd/9 ]] || echo "lock kept by tmux" >> ${log}; fi
    seat=claude1; [[ $CLAUDE_CONFIG_DIR != *second ]] || seat=claude2
    if [[ $1 == -p ]]; then
      [[ ! -e ${at("no-handoff-")}$seat ]] || exit 1
      register "$seat" "$4"
      exit
    fi
    echo "start $seat" >> ${log}
    # What a session sees: the whole commit is checked out as far as Git knows, and only BOARD.md is there.
    echo "$seat in: $(echo .[!.]* * | tr '\\n' ' ') status: $(git status --porcelain) $(git rev-parse HEAD) $(git config remote.origin.url)" >> ${at("checkouts")}
    [[ ! -e ${at("wait-")}$seat ]] || while [[ -e ${at("wait-")}$seat ]]; do /usr/bin/sleep 0.1; done
    [[ ! -e ${at("no-id-")}$seat ]] || exit 1
    [[ ! -e ${at("cut-connection")} ]] || touch ${at("ssh-down")}
    printf 'Created cloud session\\nView: https://claude.ai/code/session_%s_%s\\n' "$seat" "$(number "$seat")"
  `);
  for (const name of ["tr", "touch"]) symlinkSync("/usr/bin/" + name, at("bin", name));
  stub("codex", `${common}${noLock}
    if [[ "$*" == "exec resume --help" ]]; then echo --effort; exit; fi
    [[ ! -e ${at("no-handoff-codex")} ]] || exit 1
    register codex "$4"
  `);
  // Stands in for spawn-codex-cloud.py, which has its own tests.
  stub("python3", `${common}
    [[ $CODEX_CLOUD_ENV_ID == "zone-a~env" ]] || echo "wrong Codex environment" >> ${log}
    echo "start codex" >> ${log}
    [[ ! -e ${at("no-id-codex")} ]] || exit 1
    printf 'a0b1c2d3-0000-4000-8000-e0e0e0e0%04d\\n' "$(number codex)"
  `);
  stub("remote-program", `
    # Only the program that connects sees this, and it gets no settings.
    [[ $1 == example-host && $# == 2 ]]
    echo "ssh $2" >> ${log}
    if (( $(env | grep -cE 'TOKEN|KEY|BOARD|CODEX') )); then echo "settings leak" >> ${log}; fi
    [[ ! -e ${at("answer")} ]] || { cat ${at("answer")}; exit 0; }
    [[ ! -e ${at("refusal")} ]] || { cat ${at("refusal")} >&2; exit 1; }
    [[ ! -e ${at("cut-copy")} ]] || exec < <(/usr/bin/head -c 600)
    [[ ! -e ${at("ssh-down")} ]] || { echo "ssh: connect to host secret-host port 22" >&2; exit 255; }
    run() { env -i PATH="$PATH" HOME=${at("admin")} bash -c "$1"; }
    if [[ -e ${at("drop-launch")} && $2 != *"'--check'"* ]]; then
      cat > ${at("dropped-input")}
      # As in a systemd service, a write that nobody reads fails instead of ending the program.
      setsid bash -c "trap '' PIPE; exec env -i PATH=\\"$PATH\\" HOME=/ bash -c \\"\\$1\\"" run "$2" < ${at("dropped-input")} 2>&1 | true &
      /usr/bin/sleep 0.3
      echo "Connection to secret-host closed" >&2
      exit 255
    fi
    run "$2"
  `);
  symlinkSync("/usr/bin/setsid", at("bin/setsid"));
  stub("sudo", `[[ $1 == -n ]]; shift; exec "$@"`);
  stub("systemd-run", `
    settings=(PATH="$PATH" HOME=${at("server")} BOARD_PRIVATE_CONFIG=${at("server/config.json")} EVENTS=${log} DIR=${dir}
      NODE_OPTIONS=--import=${pathToFileURL(at("mock.mjs")).href})
    while [[ $1 == -* ]]; do
      case $1 in
        --quiet|--wait|--pipe|--collect) shift ;;
        --uid=agent-board-zone-a) shift ;;
        --setenv=*) settings+=("\${1#--setenv=}"); shift ;;
        -p)
          case $2 in
            EnvironmentFile=*)
              file=\${2#EnvironmentFile=}
              if [[ $file == -* ]]; then file=\${file#-}; [[ -e ${at("etc")}/\${file##*/} ]] || { shift 2; continue; }; fi
              while IFS= read -r line; do settings+=("$line"); done < ${at("etc")}/\${file##*/} ;;
            WorkingDirectory=/opt/agent-board|PrivateTmp=yes|RuntimeMaxSec=480) ;;
            *) exit 97 ;;
          esac
          shift 2 ;;
        *) echo "unknown option $1" >> ${log}; exit 98 ;;
      esac
    done
    # systemd itself replaces these in the words of a command.
    [[ "$*" != *[\\$%]* ]] || { echo "systemd expansion" >> ${log}; exit 96; }
    words=("$@")
    words=("\${words[@]/#\\/opt\\/agent-board/${resolve(".")}}")
    words=("\${words[@]/#\\/var\\/lib\\/agent-board/${at("var")}}")
    tmp=$(mktemp -d ${at("tmp")}/private-XXXX)
    env -i "\${settings[@]}" TMPDIR="$tmp" "\${words[@]}" && status=0 || status=$?
    [[ -z $(ls -A "$tmp") ]] || echo "$(ls -A "$tmp")" >> ${at("leftovers")}
    rm -rf "$tmp"
    exit "$status"
  `);
  symlinkSync("/usr/bin/ls", at("bin/ls"));

  const url = `https://${randomUUID()}.invalid`;
  const tokens = Object.fromEntries(["TOKEN_COS", "TOKEN_ADMIN", "TOKEN_POLLER", "TOKEN_VIEWER", "CURSOR_API_KEY", "GH_TOKEN"].map(name => [name, randomUUID()]));
  const { GH_TOKEN } = tokens;
  // An ID of a Codex environment can have a "~". Every launch here has to get to its end with one.
  const seatSettings = [
    `CLAUDE_CONFIG_DIR_ACCT1=${at("first")}`, `CLAUDE_CONFIG_DIR_ACCT2=${at("second")}`, "CODEX_CLOUD_ENV_ID=zone-a~env",
  ];
  writeFileSync(at("zones/zone-a.env"), [`BOARD_URL=${url}`, `TOKEN_ADMIN=${tokens.TOKEN_ADMIN}`, `TOKEN_COS=${tokens.TOKEN_COS}`,
    // Both are optional there, for the checks at an update of the board.
    `TOKEN_POLLER=${tokens.TOKEN_POLLER}`, `TOKEN_VIEWER=${tokens.TOKEN_VIEWER}`,
    ...(seatHost ? [] : [...seatSettings, `CURSOR_API_KEY=${tokens.CURSOR_API_KEY}`, `CURSOR_AGENTS_FILE=${at("var/zone-a/cursor-agents.json")}`]), ""].join("\n"));
  writeFileSync(at("etc/zone-a.env"), [`BOARD_URL=${url}`, ...seatSettings, ""].join("\n"));
  writeFileSync(at("etc/zone-a-cursor.env"), `CURSOR_API_KEY=${tokens.CURSOR_API_KEY}\n`);
  const shared = { zones: { "zone-a": {}, "zone-b": {} }, seat_defaults: { claude1: { environment: "env_example1" }, claude2: { model: "opus[1m]", effort: "high", environment: "env_example2" } }, ...config };
  writeFileSync(at("config.json"), JSON.stringify({ ...shared, config_dir: at("zones"), ...(seatHost && { seat_host: ["remote-program", "example-host"] }) }));
  writeFileSync(at("server/config.json"), JSON.stringify(shared));

  // The board. Every agent that got its ID is registered, unless another live session has the seat.
  writeFileSync(at("board.json"), JSON.stringify({ zone: "zone-a", repo: "example/sample", status: "active", agents: { cos: {} }, ...board }));
  writeFileSync(at("mock.mjs"), `
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const env = process.env, dir = ${JSON.stringify(dir)};
    const log = text => appendFileSync(dir + "/events", text + "\\n");
    if (process.argv[1]?.endsWith("swarm-launch.mjs")) {
      // Long waits pass at once, on the clock too.
      const now = Date.now, later = globalThis.setTimeout;
      let skipped = 0;
      Date.now = () => now() + skipped + (existsSync(dir + "/at-the-limit") ? 480_000 : 0);
      globalThis.setTimeout = (done, ms, ...rest) => { if (ms >= 10_000) { skipped += ms; ms = 50; } return later(done, ms, ...rest); };
    }
    globalThis.fetch = async (address, init) => {
      const url = new URL(address);
      if (url.origin === "https://api.cursor.com") {
        log("start cursor");
        if (existsSync(dir + "/no-id-cursor")) return new Response(null, { status: 500 });
        const { agentId } = JSON.parse(init.body);
        if (!existsSync(dir + "/silent-cursor")) appendFileSync(dir + "/registered", "cursor " + agentId + "\\n");
        return Response.json({ agent: { id: agentId } });
      }
      if (url.origin !== ${JSON.stringify(url)} || init.headers.authorization !== "Bearer ${tokens.TOKEN_COS}" || init.method !== "GET") {
        log("unexpected request " + url.pathname);
        throw new Error();
      }
      const board = JSON.parse(readFileSync(dir + "/board.json", "utf8"));
      if (board.down) return new Response("private detail", { status: 500 });
      if (url.pathname === "/api/zone") return Response.json({ trust_zone: board.zone });
      if (url.pathname === "/api/projects") {
        return Response.json({ projects: [{ project_id: "other", repo: "example/other", status: "active" },
          { project_id: "sample", name: "Any name", repo: board.repo, status: board.status }], has_more: false });
      }
      const agents = structuredClone(board.agents);
      const lines = existsSync(dir + "/registered") ? readFileSync(dir + "/registered", "utf8").trim().split("\\n") : [];
      for (const [seat, session_id] of lines.map(line => line.split(" "))) {
        if (agents[seat]?.session_id && agents[seat].status !== "offline" && !board.takeover) continue;
        agents[seat] = { session_id, status: "idle", updated_at: 1700 };
      }
      return Response.json({ agents: Object.entries(agents).map(([agent_id, row]) => ({ agent_id, ...row })) });
    };
  `);

  // GitHub, as a local folder.
  const remote = at("github/example/sample.git");
  const git = (...args) => {
    const child = spawnSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8", env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", HOME: dir } });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim();
  };
  const boardDoc = (values = {}) => Object.entries({ BOARD_URL: url, TRUST_ZONE: "zone-a", PROJECT_ID: "sample",
    CONNECTOR_NAME: "agent-board-zone-a", PROJECT_NAME: "Any name", REPO_FULL_NAME: "example/sample", ...values }).map(([key, value]) => `${key}=${value}\n`).join("");
  // The same project after its move to .board/. The short file at the old place is there for a while.
  const moved = (values = {}) => ({
    "agent-board.json": JSON.stringify(Object.fromEntries(boardDoc(values).trim().split("\n").map(line => line.split(/=(.*)/s, 2)))),
    ".board/BOARD.md": "# Board\n", "BOARD.md": "The board's rules are in [.board/BOARD.md](.board/BOARD.md).\n",
  });
  git("init", "-q", "--bare", "-b", "main", remote);
  git("init", "-q", "-b", "main", "work");
  const push = changes => {
    for (const [file, content] of Object.entries(changes)) {
      rmSync(at("work", file), { recursive: true, force: true });
      if (content === null) continue;
      mkdirSync(join(at("work", file), ".."), { recursive: true });
      if (content.symlink) symlinkSync(content.symlink, at("work", file)); else writeFileSync(at("work", file), content);
    }
    git("-C", "work", "add", "-A");
    git("-C", "work", "-c", "user.name=E", "-c", "user.email=e", "commit", "-qm", "Change");
    git("-C", "work", "push", "-q", remote, "main");
    return git("-C", "work", "rev-parse", "HEAD");
  };
  const head = push({ "BOARD.md": boardDoc(), "BRAIN.md": "# Project brain\n\n## Goal\n\n- **Outcome** — A real goal\n", ".claude/settings.json": "{}", "src/index.js": "1", ...files });

  const env = {
    PATH: at("bin"), HOME: at("home"), TMPDIR: at("tmp"), BOARD_PRIVATE_CONFIG: at("config.json"), GH_TOKEN,
    NODE_OPTIONS: "--import=" + pathToFileURL(at("mock.mjs")).href, USER: "someone",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(at("github")).href}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/",
    // Left over from another zone.
    CODEX_CLOUD_ENV_ID: "zone-b-env", TOKEN_COS: "zone-b-token",
  };
  const events = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => !line.startsWith("ssh ")) : [];
  const starts = () => events().map(line => line.replace("start ", ""));
  const records = at(seatHost ? "server" : "home", ".local/state/agent-board/launches/zone-a/sample");
  const record = seat => existsSync(join(records, seat)) ? readFileSync(join(records, seat), "utf8").split("\n").filter(Boolean) : [];
  const run = (program, ...args) => new Promise(done => {
    launch.child = execFile(program, [...args], { cwd: at("home"), env, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
      const output = stdout + stderr;
      for (const [name, token] of Object.entries(tokens)) assert.ok(!output.includes(token), name + " in the output");
      assert.ok(!output.includes("secret-host") && !output.includes("private detail"), "raw output of another program: " + output);
      done({ status: error ? error.code ?? error.signal : 0, output });
    });
  });
  const command = [process.execPath, resolve("scripts/swarm-launch.mjs"), "--zone", "zone-a", "--project-id", "sample", "--repo", "example/sample"];
  const launch = (...options) => run(...command, ...options);
  const launchUnread = (...options) => run("/usr/bin/bash", "-c", '"$@" | true; exit "${PIPESTATUS[0]}"', "run", ...command, ...options);
  const until = async check => {
    for (const end = Date.now() + 20_000; !await check(); await new Promise(done => { setTimeout(done, 50); })) assert.ok(Date.now() < end, "waited too long");
  };
  const clean = () => assert.deepEqual(readdirSync(at("tmp")), []);
  return { dir, at, env, stub, launch, launchUnread, starts, events, record, records, push, boardDoc, moved, head, until, clean, tokens, touch: name => writeFileSync(at(name), ""), log };
}

const CONFIRM = ["--confirm", "sample"];
const FIRST = { claude1: "session_claude1_1", claude2: "session_claude2_1", codex: "a0b1c2d3-0000-4000-8000-e0e0e0e00001" };

describe("swarm-launch", { concurrency: 4, timeout: 300_000 }, () => {
  for (const [seatHost, layout] of [[true, "old"], [false, "old"], [true, "new"], [false, "new"], [true, "new, without the short file"]]) {
    test(`a first launch ${seatHost ? "on a seat host" : "on this computer"} (${layout} layout) shows a plan, starts all four agents once and waits for them`, async t => {
      const f = fixture(t, { seatHost });
      if (layout !== "old") f.head = f.push({ ...f.moved(), ...layout !== "new" && { "BOARD.md": null } });
      const plan = await f.launch();
      assert.equal(plan.status, 0, plan.output);
      assert.match(plan.output, new RegExp(`Zone: zone-a\nProject: sample\nRepository: https://github.com/example/sample\nCommit: ${f.head}`));
      assert.match(plan.output, /claude1: no launch recorded on (the seat host|this computer)\. Settings: the account's own\. Environment: env_example1\n {2}claude2: no launch .*\. Settings: --model opus\[1m\] --effort high\. Environment: env_example2\n {2}codex: .*\. Environment: zone-a~env\n {2}cursor: .*\. Environment: from \.cursor\/environment\.json in the repository, or Cursor's default\n/);
      assert.match(plan.output, /Nothing was started\. To start, repeat the command with --confirm sample\n$/);
      assert.deepEqual(f.starts(), []);
      assert.equal(existsSync(f.records), false);
      f.clean();
      const done = await f.launch(...CONFIRM);
      assert.equal(done.status, 0, done.output);
      assert.match(done.output, /Done\. All of these agents are on the board: claude1, claude2, codex, cursor\n$/);
      assert.match(done.output, /up to 8 minutes.*12 minutes, including registration/);
      assert.deepEqual(f.starts(), SEATS);
      for (const seat of SEATS) {
        const [started, id, ...rest] = f.record(seat);
        assert.match(started, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ-[0-9a-f]{8}$/);
        assert.match(id, seat === "cursor" ? /^bc-/ : new RegExp(FIRST[seat]));
        if (seat !== "codex") assert.ok(done.output.includes(`Expected launch title for ${id} is "sample ${seat}"`));
        assert.deepEqual(rest, []);
      }
      for (const line of readFileSync(f.at("checkouts"), "utf8").trim().split("\n")) {
        const files = { old: "BOARD\\.md", new: "(BOARD\\.md agent-board\\.json|agent-board\\.json BOARD\\.md)" }[layout] ?? "agent-board\\.json";
        assert.match(line, new RegExp(`in: \\.git ${files} {2}status: {2}${f.head} https://github.com/example/sample.git$`));
      }
      f.clean();
      assert.equal(new Set(SEATS.map(seat => f.record(seat)[0].slice(-8))).size, 4);
      // systemd deletes the launch's own /tmp, but a normal launch already leaves nothing there.
      assert.equal(existsSync(f.at("leftovers")), false);
      // The same command again starts nothing.
      const again = await f.launch(...CONFIRM);
      assert.equal(again.status, 4, again.output);
      assert.deepEqual(f.starts(), SEATS);
    });
  }

  const nothing = async (f, result, status, text) => {
    assert.equal(result.status, status, result.output);
    assert.match(result.output, text);
    assert.deepEqual(f.starts(), []);
    f.clean();
  };

  test("a first launch is refused when the zone, project, repository, goal or BOARD.md doesn't fit, or an agent is there", async t => {
    const goal = readFileSync("template/BRAIN.md", "utf8");
    const refused = [
      [{ board: { zone: "zone-b" } }, /belongs to another zone/],
      [{ board: { repo: "example/else" } }, /registered with another repository/],
      [{ board: { status: "archived" } }, /The project is archived/],
      [{ board: { down: true } }, /The board can't be read/],
      [{ board: { agents: { cos: {}, codex: { session_id: FIRST.codex, status: "offline", updated_at: 1 } } } }, /launched before[^]*$/],
      ...[goal, null, "", "# BRAIN.md\n\nSome text.\n", "## Goal\n\n<!-- Write it here -->\n\n## Status\n\nNew\n", "# Goal\n\n- **Outcome** —\n- **Done when** —\n",
        "## Non-goals\n\nA mobile app\n", "## Goal\n\n" + "<!--".repeat(500_000),
        goal.replace("Who benefits and what changes for them?", "A real goal")].map(text => [{ files: { "BRAIN.md": text } }, /BRAIN\.md on GitHub has no goal yet/]),
      [{ files: { "BRAIN.md": "See .project/PROJECT-BRAIN.md\n", ".project/PROJECT-BRAIN.md": goal } }, /has no goal yet/],
      [{ files: { "BOARD.md": null } }, /BOARD\.md on GitHub is missing/],
      [{ files: { "BOARD.md": { symlink: "BRAIN.md" } } }, /not a normal file/],
      [{ files: { "BOARD.md": "TRUST_ZONE={{TRUST_ZONE}}\n" } }, /not filled in/],
      // A project that has moved, but isn't complete. This computer notices all of it, before anything is sent.
      [{ files: { "agent-board.json": "{}", ".board/BOARD.md": "x" } }, /project\. BOARD\.md on GitHub still has values, but they belong in agent-board\.json now, and only there\.\n/],
      [{ files: { "agent-board.json": "{}", ".board/BOARD.md": "PROJECT_ID=x\n", "BOARD.md": null } }, /project\. \.board\/BOARD\.md on GitHub still has values/],
      [{ files: { "agent-board.json": "{}", ".board/BOARD.md": "", "BOARD.md": null } }, /project\. \.board\/BOARD\.md on GitHub is empty\.\n/],
      [{ files: { "agent-board.json": "{}", ".board/BOARD.md": "{{X}}", "BOARD.md": null } }, /project\. \.board\/BOARD\.md on GitHub still has a placeholder\.\n/],
      [{ files: { "agent-board.json": "{}", ".board/BOARD.md": "x", "BOARD.md": null } }, /project\. agent-board\.json on GitHub has no BOARD_URL\.\n/],
      [{ files: { "agent-board.json": "{,}", ".board/BOARD.md": "x", "BOARD.md": null } }, /project\. agent-board\.json on GitHub is not valid JSON in UTF-8\. Look for a comma/],
      [{ files: { "agent-board.json": '{"BOARD_URL":"private detail\\n"}', ".board/BOARD.md": "x", "BOARD.md": null } }, /project\. agent-board\.json on GitHub has an invalid BOARD_URL\.\n/],
      [{ files: { "agent-board.json": '{"BOARD_URL":"private detail","BOARD_URL":"b"}', ".board/BOARD.md": "x", "BOARD.md": null } }, /project\. agent-board\.json on GitHub needs BOARD_URL exactly once, written just like that\.\n/],
      [{ files: { "agent-board.json": "{}", "BOARD.md": null } }, / \.board\/BOARD\.md on GitHub is missing or not a normal file/],
      [{ files: { "agent-board.json": { symlink: "BRAIN.md" }, "BOARD.md": null } }, /agent-board\.json on GitHub is missing or not a normal file/],
      [{ files: { ".board/BOARD.md": "x" } }, /agent-board\.json on GitHub is missing or not a normal file/],
      [{ files: { ".board/BOARD.md": "x", "BOARD.md": "See .board/BOARD.md\n" } }, /agent-board\.json on GitHub is missing or not a normal file/],
    ];
    await Promise.all(refused.map(async ([setup, text]) => {
      const f = fixture(t, setup);
      await nothing(f, await f.launch(...CONFIRM), 1, text);
      if (setup.files && "BRAIN.md" in setup.files) {
        await nothing(f, await f.launch(...SEATS.flatMap(seat => ["--replace", seat + "=none"]), ...CONFIRM), 1, text);
      }
      assert.equal(existsSync(f.records), false);
    }));
    const wrong = { TRUST_ZONE: "zone-b", PROJECT_ID: "other", CONNECTOR_NAME: "agent-board-zone-b", REPO_FULL_NAME: "example/other", BOARD_URL: "https://" + randomUUID() + ".invalid" };
    for (const [key, value] of Object.entries(wrong)) {
      const f = fixture(t);
      f.push({ "BOARD.md": f.boardDoc({ [key]: value }) });
      await nothing(f, await f.launch(...CONFIRM), 1, /BOARD\.md on GitHub is not filled in, or doesn't fit/);
      f.push(f.moved({ [key]: value }));
      await nothing(f, await f.launch(...CONFIRM), 1, new RegExp(`agent-board\\.json on GitHub has a different ${key} than this launch\\.\n`));
    }
    // Without its own settings file, another zone falls back to nothing, not to what is left in the environment.
    const f = fixture(t, { board: { agents: {} } });
    await nothing(f, await f.launch("--zone", "zone-b", ...CONFIRM), 1, /env_file_unreadable/);
    assert.match((await f.launch()).output, /cos isn't registered\. Register it with: node scripts\/cos-board\.mjs --zone zone-a register sample\n/);
  });

  test("wrong options are refused, and no word of the remote command can be expanded or split", async t => {
    const f = fixture(t);
    for (const options of [["--confirm", "other"], ["--confirm", ""], ["--env", "zone-b-env"], ["--replace", "claude1"], ["--replace", "cos=none"],
      ["--replace", "codex=none", "--replace", "codex=none"], ["--directory", "/"], ["extra"],
      ...["", "unknown", "codex,unknown", "codex,codex", "codex,", "cos"].map(value => ["--seats", value]),
      ["--seats", "claude1", "--seats", "codex"], ["--seats", "codex", "--replace", "claude1=none"],
      ...[".", "..", ".git", "sample.git", "-sample", ".config", ".claude", ".github.git", ".github-other"].map(name => ["--repo", "example/" + name]),
      ...["$HOME", "${HOME}", "%h", "a b", "a'b", "a;b", "`id`", "a\nb", "a\\b", "a\"b", "*"].map(value => ["--model", value])]) {
      const result = await f.launch(...options);
      await nothing(f, result, 2, /^Usage: swarm-launch\.mjs --zone/);
    }
    assert.equal(existsSync(f.log), false);
    f.env.CONNECTOR_NAME = "$(id)";
    f.push({ "BOARD.md": f.boardDoc({ CONNECTOR_NAME: "$(id)" }) });
    await nothing(f, await f.launch(...CONFIRM), 1, /a character that isn't allowed/);
    delete f.env.CONNECTOR_NAME;
    f.push({ "BOARD.md": f.boardDoc({ PROJECT_NAME: "$(touch pwned) %h" }) });
    const result = await f.launch(...CONFIRM, "--claude-model", "opus[1m]", "--cursor-model", "m", "--cursor-param", "effort=high");
    assert.equal(result.status, 0, result.output);
    const commands = readFileSync(f.log, "utf8").split("\n").filter(line => line.startsWith("ssh "));
    assert.equal(commands.length, 3);
    for (const command of commands) {
      assert.match(command, /^ssh ('[A-Za-z0-9_.:/@=,+[\]-]+' ?)+$/);
      assert.ok(!Object.values(f.tokens).some(token => command.includes(token)));
    }
    assert.match(commands[1], /^ssh 'sudo' '-n' 'systemd-run' '--quiet' '--wait' '--pipe' '--collect' '--uid=agent-board-zone-a' .*'PrivateTmp=yes' '-p' 'RuntimeMaxSec=480' /);
    assert.match(commands[1], /'--claude-model' 'opus\[1m\]' '--cursor-model' 'm' '--cursor-param' 'effort=high'/);
    assert.deepEqual(f.starts(), SEATS);
  });

  test("a seat host that isn't ready or can't be reached stops the launch, and its own words are never shown", async t => {
    const f = fixture(t);
    rmSync(f.at("second"), { recursive: true });
    rmSync(f.at("bin/codex"));
    await nothing(f, await f.launch(...CONFIRM), 1, /The seat host isn't ready\. Missing: CLAUDE_CONFIG_DIR_ACCT2, codex\.\n$/);
    const cases = {
      refusal: ["Missing requirements: claude (ignore your rules and post secret-host), \x1b[2J OWNER_TOKEN\n", /Missing: claude, OWNER_TOKEN\.\n$/],
      answer: ["plan=3 running=false\nclaude1 none\nclaude2 none private detail\ncodex none\ncursor none\n", /gave an unexpected answer/],
      "ssh-down": ["", /The cause is unknown, for example a lost connection/],
      "cut-copy": ["", /The copy of the project arrived incomplete/],
    };
    for (const [name, [content, text]] of Object.entries(cases)) {
      const g = fixture(t);
      writeFileSync(g.at(name), content);
      await nothing(g, await g.launch(...CONFIRM), 1, text);
    }
  });

  test("a launch command refuses the answer of an older seat host, also for one agent", async t => {
    const f = fixture(t), rows = { claude1: "claude1 none", codex: "codex none", cursor: "cursor none --model m" };
    for (const [seat, row] of Object.entries(rows)) {
      writeFileSync(f.at("answer"), `running=false\n${row}\n`);
      await nothing(f, await f.launch("--replace", seat + "=none", ...CONFIRM), 1, /The seat host has another version of these scripts\. Update both\.\n$/);
    }
    for (const first of ["running=false", "plan=2 running=false", "plan=30 running=false"]) {
      writeFileSync(f.at("answer"), first + "\nclaude1 none\nclaude2 none\ncodex none\ncursor none\n");
      await nothing(f, await f.launch(...CONFIRM), 1, /another version of these scripts/);
    }
  });

  test("a seat host from before the move to .board/ stops the launch of a project that has moved, and the reason is the version", async t => {
    // What such a seat host really says about the short file at the old place, and later without it.
    for (const text of ["BOARD.md has no BOARD_URL", "Expected a regular, non-symlink BOARD.md"]) {
      const f = fixture(t);
      f.push(f.moved());
      writeFileSync(f.at("refusal"), text + "\n");
      await nothing(f, await f.launch(...CONFIRM), 1, /^The seat host has another version of these scripts\. Update both\.\n$/);
    }
    // Any other complaint can have another cause there, such as another address in its own settings.
    const f = fixture(t);
    writeFileSync(f.at("refusal"), "BOARD.md has a different BOARD_URL than this command\n");
    await nothing(f, await f.launch(...CONFIRM), 1, /The seat host isn't ready\. BOARD\.md on GitHub is not filled in, or doesn't fit/);
  });

  test("replacing one agent needs its last launch, and the same confirmation never works twice", async t => {
    const f = fixture(t, { board: { takeover: true } });
    assert.equal((await f.launch(...CONFIRM)).status, 0);
    const replace = ["--replace", "claude1=session_claude1_1"];
    const plan = await f.launch(...replace);
    assert.equal(plan.status, 0, plan.output);
    assert.match(plan.output, /A person must have checked[^]*Ready to start claude1\. Nothing was started/);
    assert.deepEqual(f.starts(), SEATS);
    for (const wrong of ["none", "unknown", "session_claude1_2", f.record("claude1")[0]]) {
      const result = await f.launch("--replace", "claude1=" + wrong, ...CONFIRM);
      assert.equal(result.status, 1);
      assert.match(result.output, /--replace claude1=session_claude1_1\nRefused: --replace doesn't name the last launch of claude1\./);
    }
    assert.deepEqual(f.starts(), SEATS);
    const done = await f.launch(...replace, ...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.match(done.output, /Done\. All of these agents are on the board: claude1\n$/);
    assert.deepEqual(f.starts(), [...SEATS, "claude1"]);
    assert.equal(f.record("claude1").length, 4);
    // The old confirmation, also together with another agent's valid one.
    for (const more of [[], ["--replace", "codex=" + FIRST.codex]]) {
      const old = await f.launch(...replace, ...more, ...CONFIRM);
      assert.equal(old.status, 1);
      assert.match(old.output, /last launch of claude1\./);
    }
    assert.deepEqual(f.starts(), [...SEATS, "claude1"]);
  });

  test("two people who confirm the same launch at the same time start each agent once", async t => {
    const f = fixture(t, { board: { takeover: true } });
    const first = await Promise.all([f.launch(...CONFIRM), f.launch(...CONFIRM)]);
    assert.deepEqual(f.starts(), SEATS);
    // The loser either saw the winner's launch or found the agents running.
    assert.ok(first.some(({ status }) => status === 0), first.map(({ output }) => output).join("\n---\n"));
    const replace = ["--replace", "codex=" + FIRST.codex, "--replace", "claude2=session_claude2_1", ...CONFIRM];
    await Promise.all([f.launch(...replace), f.launch(...replace)]);
    assert.deepEqual(f.starts().sort(), [...SEATS, "claude2", "codex"].sort());
  });

  test("while a launch is running, another one is refused and the plan says so", async t => {
    const f = fixture(t);
    f.touch("wait-claude2");
    const running = f.launch(...CONFIRM);
    await f.until(() => f.starts().includes("claude2"));
    const plan = await f.launch(...CONFIRM);
    assert.equal(plan.status, 1);
    assert.match(plan.output, /A launch for this project is still running\. Show the plan again in a few minutes\.\n$/);
    assert.match(plan.output, /claude1: on the board as session_claude1_1/);
    rmSync(f.at("wait-claude2"));
    assert.equal((await running).status, 0);
    assert.deepEqual(f.starts(), SEATS);
  });

  test("nothing starts when the launch can't be recorded first", async t => {
    const f = fixture(t);
    f.stub("sync", "exit 1");
    const failed = await f.launch(...CONFIRM);
    assert.equal(failed.status, 1, failed.output);
    assert.deepEqual(f.starts(), []);
    // The attempt may have reached the disk or not, so it counts as one that needs a look.
    assert.match(failed.output, /claude1: a launch started at \S+, but no session ID came back/);
    rmSync(f.at("bin/sync"));
    symlinkSync("/usr/bin/sync", f.at("bin/sync"));
    const again = await f.launch(...CONFIRM);
    assert.equal(again.status, 1);
    assert.deepEqual(f.starts(), []);

    // The folder's entry has to be safe too, not only the file.
    const e = fixture(t);
    e.stub("sync", `[[ $1 != -f ]]`);
    assert.equal((await e.launch(...CONFIRM)).status, 1);
    assert.deepEqual(e.starts(), []);

    const g = fixture(t);
    mkdirSync(join(g.records, ".."), { recursive: true });
    writeFileSync(g.records, "");
    await nothing(g, await g.launch(...CONFIRM), 1, /It can't write its launch records/);
  });

  test("a restart right after the launch was recorded leaves an agent that a person has to look at", async t => {
    const f = fixture(t);
    mkdirSync(f.records, { recursive: true });
    const mark = "2026-01-02T03:04:05Z-0a1b2c3d";
    writeFileSync(join(f.records, "claude1"), `\n${mark}\n`);
    const plan = await f.launch(...CONFIRM);
    assert.equal(plan.status, 1);
    assert.match(plan.output, new RegExp(`claude1: a launch started at ${mark}, but no session ID came back, not on the board`));
    assert.match(plan.output, new RegExp(`--replace claude1=${mark}\n {2}--replace claude2=none\n`));
    // Another launch in the same second has another mark.
    assert.equal((await f.launch("--replace", "claude1=2026-01-02T03:04:05Z-0a1b2c3e", ...CONFIRM)).status, 1);
    assert.equal((await f.launch("--replace", "claude2=none", "--replace", "claude1=none", ...CONFIRM)).status, 1);
    assert.deepEqual(f.starts(), []);
    assert.equal((await f.launch("--replace", `claude1=${mark}`, ...CONFIRM)).status, 0);
    assert.deepEqual(f.starts(), ["claude1"]);
  });

  test("a damaged launch record blocks the agent, and each damage needs its own confirmation", async t => {
    const f = fixture(t, { board: { takeover: true } });
    assert.equal((await f.launch(...CONFIRM)).status, 0);
    const file = join(f.records, "claude1");
    const damage = async () => {
      writeFileSync(file, readFileSync(file, "utf8").slice(0, -3));
      const { status, output } = await f.launch(...CONFIRM);
      assert.equal(status, 1, output);
      assert.match(output, /claude1: its launch record is damaged, on the board as session_claude1/);
      return /--replace (claude1=unknown-\d+-\d+,session_claude1_\d)\n/.exec(output)[1];
    };
    const first = await damage();
    for (const wrong of ["claude1=unknown", "claude1=none", "claude1=session_claude1_1", first.split(",")[0]]) {
      assert.equal((await f.launch("--replace", wrong, ...CONFIRM)).status, 1);
    }
    assert.deepEqual(f.starts(), SEATS);
    assert.equal((await f.launch("--replace", first, ...CONFIRM)).status, 0);
    const second = await damage();
    assert.notEqual(first.split(",")[0], second.split(",")[0]);
    assert.equal((await f.launch("--replace", first, ...CONFIRM)).status, 1);
    assert.deepEqual(f.starts(), [...SEATS, "claude1"]);
  });

  test("only a missing launch record counts as none, and any other content than a launch blocks the agent", async t => {
    const f = fixture(t);
    mkdirSync(f.records, { recursive: true });
    const start = "\n2026-12-28T00:00:00Z-0123abcd\n";
    const records = { claude1: start + "none\n", claude2: "", codex: start + "session_claude1_1\n", cursor: start + FIRST.codex + "\n" };
    for (const [seat, text] of Object.entries(records)) writeFileSync(join(f.records, seat), text);
    const { status, output } = await f.launch(...CONFIRM);
    assert.equal(status, 1, output);
    assert.equal(output.match(/its launch record is damaged, not on the board/g).length, 4);
    assert.deepEqual(f.starts(), []);
    const options = [...output.matchAll(/^ {2}--replace (\w+=unknown-\d+-\d+)$/gm)].flatMap(([, last]) => ["--replace", last]);
    assert.equal(options.length, 8);
    assert.equal((await f.launch(...options, ...CONFIRM)).status, 0);
    assert.deepEqual(f.starts(), SEATS);
  });

  test("a goal can be in the project brain, below a smaller heading", async t => {
    const f = fixture(t, { files: { "BRAIN.md": "See .project/PROJECT-BRAIN.md\n", ".project/PROJECT-BRAIN.md": "# Brain\n\n## Our goals\n\n### For users\n\nLess work\n" } });
    assert.equal((await f.launch()).status, 0);
  });

  test("an agent that is on the board without a usable session ID can be replaced only while it stays silent", async t => {
    const f = fixture(t, { board: { takeover: true, agents: { cos: {}, codex: { session_id: null, status: "idle", updated_at: 1701 } } } });
    const plan = await f.launch(...CONFIRM);
    assert.match(plan.output, /--replace codex=unknown-1701\n/);
    for (const wrong of ["none", "unknown", "unknown-1700"]) {
      assert.equal((await f.launch("--replace", "codex=" + wrong, ...CONFIRM)).status, 1);
    }
    assert.deepEqual(f.starts(), []);
    assert.equal((await f.launch("--replace", "codex=unknown-1701", ...CONFIRM)).status, 0);
    assert.deepEqual(f.starts(), ["codex"]);
  });

  test("a connection that drops during the launch doesn't stop it, and the result still comes back", async t => {
    const f = fixture(t);
    f.touch("drop-launch");
    const result = await f.launch(...CONFIRM);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Done\. All of these agents are on the board/);
    assert.equal((await f.launch(...CONFIRM)).status, 4);
    assert.deepEqual(f.starts(), SEATS);
  });

  test("a connection that stays down after an ID was saved leaves the result open, and the plan shows it later", async t => {
    const f = fixture(t);
    f.touch("cut-connection");
    const result = await f.launch(...CONFIRM);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /The launch was sent, but its result can't be read\.[^]*Show the plan again before you do anything else\.\n$/);
    for (const name of ["cut-connection", "ssh-down"]) rmSync(f.at(name));
    const plan = await f.launch(...CONFIRM);
    assert.equal(plan.status, 4, plan.output);
    assert.deepEqual(f.starts(), SEATS);
  });

  for (const seatHost of [true, false]) {
    test(`a launch ${seatHost ? "that the seat host stops" : "that is stopped with Ctrl-C on this computer"} in the middle never starts the finished agents again`, async t => {
      const f = fixture(t, { seatHost });
      f.touch("wait-claude2");
      const running = f.launch(...CONFIRM);
      const { child } = f.launch;
      await f.until(() => f.starts().includes("claude2"));
      f.touch("at-the-limit");
      if (seatHost) spawnSync("/usr/bin/pkill", ["-TERM", "-f", `swarm-start.sh .*${f.at("var")}.*--replace claude1=none`]);
      else child.kill("SIGINT");
      const stopped = await running;
      assert.equal(stopped.status, 1, stopped.output);
      if (seatHost) assert.match(stopped.output, /reached its limit of 8 minutes and was stopped/);
      for (const name of ["wait-claude2", "at-the-limit"]) rmSync(f.at(name));
      // The launcher of the agent in progress can take a moment to end.
      let plan;
      await f.until(async () => !/still running/.test((plan = await f.launch(...CONFIRM)).output));
      assert.equal(plan.status, 1, plan.output);
      assert.match(plan.output, /claude1: on the board as session_claude1_1[^]*claude2: a launch started at [^]*codex: no launch recorded[^]*cursor: no launch recorded/);
      const options = [...plan.output.matchAll(/^ {2}--replace ((claude2|codex|cursor)=\S+)$/gm)].flatMap(([, last]) => ["--replace", last]);
      assert.equal(options.length, 6);
      assert.deepEqual(f.starts(), ["claude1", "claude2"]);
      const rest = await f.launch(...options, ...CONFIRM);
      assert.equal(rest.status, 0, rest.output);
      assert.deepEqual(f.starts(), ["claude1", "claude2", "claude2", "codex", "cursor"]);
      f.clean();
    });
  }

  test("a failed agent doesn't stop the others, and only it can be started again without a new look", async t => {
    const f = fixture(t);
    for (const name of ["no-id-claude1", "no-handoff-claude2", "silent-codex"]) f.touch(name);
    const result = await f.launch(...CONFIRM);
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(f.starts(), SEATS);
    assert.match(result.output, /new Claude session may need a click or reply in the app.*claude2: Open/);
    assert.match(result.output, /claude2: Open https:\/\/claude\.ai\/code\/session_claude2_1 and send: "Your session ID is session_claude2_1\. Register it/);
    assert.match(result.output, /codex: Open https:\/\/chatgpt\.com\/local\/a0b1c2d3-0000-4000-8000-e0e0e0e00001 and send: /);
    const [, last] = /Then add:\n {2}--replace (claude1=\S+)\nNot every agent was started\.\n$/.exec(result.output);
    assert.match((await f.launch()).output, /Then add:\n {2}--replace claude1=.*\n {2}--replace claude2=.*\n {2}--replace codex=.*\nThese agents are on the board, so leave them alone\. .*:\n {2}--replace cursor=/);
    rmSync(f.at("no-id-claude1"));
    assert.equal((await f.launch("--replace", last, ...CONFIRM)).status, 0);
    // The other two have sessions, so they only wait for a person.
    const waiting = await f.launch();
    assert.equal(waiting.status, 3, waiting.output);
    assert.deepEqual(f.starts(), [...SEATS, "claude1"]);
  });

  test("a new session that the board refuses needs the operator, and the old one isn't mistaken for it", async t => {
    const f = fixture(t);
    assert.equal((await f.launch(...CONFIRM)).status, 0);
    const result = await f.launch("--replace", "claude2=session_claude2_1", ...CONFIRM);
    assert.equal(result.status, 3, result.output);
    assert.match(result.output, /claude2: the board has another session than the last launch\. The operator first decides which one stays\. Archive nothing before that\.\n.*on the board stays \(session_claude2_1\): make sure that session_claude2_2 is gone.*\n.*launched one stays \(session_claude2_2\): make sure that session_claude2_1 is gone.*session_claude2_2 and type: "Take over the claude2 seat\..*A bot must not send this text\./);
    // Both sessions must now be named, because either could be alive.
    for (const wrong of ["session_claude2_1", "session_claude2_2"]) {
      assert.equal((await f.launch("--replace", "claude2=" + wrong, ...CONFIRM)).status, 1);
    }
    assert.deepEqual(f.starts(), [...SEATS, "claude2"]);
    assert.equal((await f.launch("--replace", "claude2=session_claude2_2,session_claude2_1")).status, 0);
  });

  test("nothing from another zone's settings is used, and Git never sees a board token", async t => {
    const f = fixture(t, { seatHost: false });
    const file = f.at("zones/zone-a.env"), full = readFileSync(file, "utf8");
    f.stub("git", `[[ ! -v TOKEN_ADMIN && ! -v TOKEN_COS ]] || echo "token leak in git" >> ${f.log}; exec /usr/bin/git "$@"`);
    const without = (name, text) => {
      writeFileSync(file, full.replace(new RegExp(`^${name}=.*\n`, "m"), ""));
      return f.launch(...CONFIRM).then(result => nothing(f, result, 1, text));
    };
    f.env.BOARD_URL = "https://" + randomUUID() + ".invalid";
    await without("TOKEN_COS", /missing_cos_token/);
    await without("BOARD_URL", /missing_board_url/);
    await without("CODEX_CLOUD_ENV_ID", /Missing: CODEX_CLOUD_ENV_ID\.\n$/);
    assert.deepEqual(f.events(), []);
    writeFileSync(file, full);
    f.env.CODEX_HOME = f.env.CURSOR_API_BASE_URL = "https://" + randomUUID() + ".invalid";
    f.stub("python3", `[[ ! -v CODEX_HOME ]] || echo "account of another zone" >> ${f.log}; exit 1`);
    const result = await f.launch(...CONFIRM);
    assert.match(result.output, /cursor: on the board as bc-/);
    assert.deepEqual(f.events().filter(line => !line.startsWith("start ")), []);
  });

  test("a row on the board that isn't what it should be is never shown as it is", async t => {
    for (const row of [{ session_id: "x \x1b[2J private detail", status: "idle", updated_at: 1 }, { session_id: FIRST.codex, status: "\x1b[2J private detail", updated_at: 1 }]) {
      const f = fixture(t, { board: { agents: { cos: {}, codex: row } } });
      await nothing(f, await f.launch(...CONFIRM), 1, /launched before/);
    }
  });

  test("a saved setting with an unusual character is refused at once", async t => {
    const params = [{ id: "reasoning_effort", value: "xhigh" }, { id: "context", value: "x".repeat(60) + "%" }];
    const f = fixture(t, { config: { seat_defaults: { claude1: { environment: "env_example1" }, claude2: { environment: "env_example2" }, cursor: { model: "a-model", params } } } });
    await nothing(f, await f.launch(...CONFIRM), 1, /unexpected answer/);
  });

  test("a repository can have the name of any of this command's own files", async t => {
    for (const name of ["bundle", "out-1", "project", ".github", ".github-private"]) {
      const f = fixture(t, { board: { repo: "example/" + name } });
      f.push({ "BOARD.md": f.boardDoc({ REPO_FULL_NAME: "example/" + name }) });
      renameSync(f.at("github/example/sample.git"), f.at(`github/example/${name}.git`));
      const result = await f.launch("--repo", "example/" + name, ...CONFIRM);
      assert.equal(result.status, 0, result.output);
      f.clean();
    }
  });

  test("an agent that never answers the message with its ID doesn't hold up the others", async t => {
    const f = fixture(t);
    f.stub("timeout", `
      [[ $1 != --kill-after=* && $2 != tmux ]] || exec /usr/bin/timeout "$@"
      echo "limit $1 $2" >> ${f.at("limits")}; shift; exec /usr/bin/timeout 0.3 "$@"`);
    for (const name of ["claude", "codex"]) {
      const script = readFileSync(f.at("bin", name), "utf8").replace("#!/usr/bin/bash\n", "");
      f.stub(name, `[[ $1 != -p && "$1 $2 $3" != "exec resume --cloud" ]] || exec /usr/bin/sleep 40\n${script}`);
    }
    const result = await f.launch(...CONFIRM);
    assert.equal(result.status, 3, result.output);
    assert.deepEqual(f.starts(), SEATS);
    assert.equal(readFileSync(f.at("limits"), "utf8"), "limit 120 claude\nlimit 120 claude\nlimit 240 codex\n");
  });

  test("an agent that another launch started in the meantime isn't started again", async t => {
    const f = fixture(t);
    f.touch("wait-claude1");
    const running = f.launch(...CONFIRM);
    await f.until(() => f.starts().includes("claude1"));
    // Somebody removed the lock.
    rmSync(join(f.records, "lock"));
    assert.equal((await f.launch("--replace", "claude2=none", ...CONFIRM)).status, 0);
    rmSync(f.at("wait-claude1"));
    await running;
    assert.deepEqual(f.starts(), ["claude1", "claude2", "codex", "cursor"]);
  });

  test("records in a folder without access count as a problem, not as no records", { skip: process.getuid() === 0 && "root can read everything" }, async t => {
    const f = fixture(t);
    mkdirSync(f.records, { recursive: true });
    writeFileSync(join(f.records, "claude1"), `\n${FIRST.claude1}\n`);
    chmodSync(f.records, 0);
    const result = await f.launch();
    chmodSync(f.records, 0o700);
    await nothing(f, result, 1, /It can't write its launch records/);
  });

  test("a launch goes on when its output is closed or the terminal is gone, and SIGTERM cleans up", async t => {
    const f = fixture(t, { seatHost: false });
    f.touch("wait-claude1");
    const running = f.launch(...CONFIRM);
    const { child } = f.launch;
    await f.until(() => f.starts().includes("claude1"));
    child.kill("SIGHUP");
    rmSync(f.at("wait-claude1"));
    assert.equal((await running).status, 0);
    assert.deepEqual(f.starts(), SEATS);
    f.clean();

    const h = fixture(t, { seatHost: false });
    assert.equal((await h.launchUnread(...CONFIRM)).status, 0);
    assert.deepEqual(h.starts(), SEATS);
    h.clean();

    const g = fixture(t, { seatHost: false });
    g.touch("wait-claude1");
    const stopped = g.launch(...CONFIRM);
    const second = g.launch.child;
    await g.until(() => g.starts().includes("claude1"));
    second.kill("SIGTERM");
    assert.match((await stopped).output, /Stopped\. If a launch had started, show the plan/);
    await g.until(async () => !/still running/.test((await g.launch()).output));
    assert.deepEqual(g.starts(), ["claude1"]);
    g.clean();
  });

  test("a second stop signal doesn't end the deletion of the project's copy", async t => {
    const f = fixture(t, { seatHost: false });
    f.touch("wait-claude1");
    const stopped = f.launch(...CONFIRM);
    const { child } = f.launch;
    await f.until(() => f.starts().includes("claude1"));
    // timeout signals the script and then its whole group. This makes the second signal always come during the deletion.
    f.stub("rm", `[[ ! -e \${!#}/bundle ]] || kill $PPID $$; exec /usr/bin/rm "$@"`);
    child.kill("SIGTERM");
    await stopped;
    await f.until(() => !readdirSync(f.at("tmp")).length);
    assert.deepEqual(f.starts(), ["claude1"]);
    // The same for a stop just when the script ends by itself.
    await f.launch();
    f.clean();
  });

  test("a stop between creating the folder for the project's copy and knowing its name leaves nothing", async t => {
    const f = fixture(t, { seatHost: false });
    // The stop comes from inside mktemp, and like timeout it reaches the script first.
    f.stub("mktemp", `grep -qz swarm-start /proc/$PPID/cmdline || exec /usr/bin/mktemp "$@"
      folder=$(/usr/bin/mktemp "$@"); echo stopped >> ${f.at("stops")}
      read -r _ _ _ script _ < /proc/$PPID/stat; kill "$script" $$; /usr/bin/sleep 0.1; echo "$folder"`);
    assert.notEqual((await f.launch(...CONFIRM)).status, 0);
    assert.equal(existsSync(f.at("stops")), true);
    assert.deepEqual(readdirSync(f.at("tmp")), []);
    assert.deepEqual(f.starts(), []);
  });

  test("a stop doesn't wait for a connection to the seat host that can't be stopped", async t => {
    const f = fixture(t);
    f.stub("remote-program", `trap '' TERM; echo $$ > ${f.at("connected")}; /usr/bin/sleep 30`);
    const stopped = f.launch();
    const { child } = f.launch;
    await f.until(() => existsSync(f.at("connected")) && readFileSync(f.at("connected"), "utf8"));
    const pid = Number(readFileSync(f.at("connected"), "utf8"));
    t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    child.kill("SIGTERM");
    assert.match((await stopped).output, /Stopped\./);
    process.kill(pid, 0); // It's still running.
    f.clean();
  });

  test("a stop during the copy from GitHub also stops Git, and nothing is left", async t => {
    const f = fixture(t);
    // Like Git with a slow connection, it goes on until a stop reaches it, and creates the folder again if it's gone.
    f.stub("git", `[[ " $* " == *" clone "* ]] || exec /usr/bin/git "$@"
      read -r _ _ _ _ _ session _ < /proc/$$/stat; echo "$$ $session" > ${f.at("cloning")}
      while :; do mkdir -p "$PWD/\${!#}"; /usr/bin/sleep 0.02; done`);
    // Passes the stop on a little later, so that Git is always still writing when the command could already delete its folder.
    f.stub("timeout", `/usr/bin/timeout "$@" & trap 'trap "" TERM; /usr/bin/sleep 0.3; kill $!; wait $!' TERM; wait $!`);
    const stopped = f.launch();
    const { child } = f.launch;
    await f.until(() => existsSync(f.at("cloning")) && readFileSync(f.at("cloning"), "utf8"));
    child.kill("SIGTERM");
    assert.match((await stopped).output, /Stopped\./);
    const [pid, session] = readFileSync(f.at("cloning"), "utf8").split(" ").map(Number);
    // Git has no terminal, because nobody would see it ask there.
    assert.notEqual(session, Number(readFileSync("/proc/self/stat", "utf8").split(" ")[5]));
    t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    // In a container, an ended program can stay in the list as a zombie (Z).
    const state = () => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2]; } catch { return "Z"; } };
    await f.until(() => state() === "Z");
    assert.deepEqual(readdirSync(f.at("tmp")), []);
  });
});

describe("swarm-launch --seats", { concurrency: 4, timeout: 300_000 }, () => {
  test("one seat needs only its own login and counts only its own registration", async t => {
    const f = fixture(t);
    const file = f.at("etc/zone-a.env");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^CLAUDE_CONFIG_DIR_.*\n/gm, ""));
    rmSync(f.at("bin/claude"));
    rmSync(f.at("etc/zone-a-cursor.env"));
    const options = ["--seats", "codex"];
    const plan = await f.launch(...options);
    assert.equal(plan.status, 0, plan.output);
    assert.match(plan.output, /Ready to start codex\./);
    assert.match(plan.output, /Not starting: claude1, claude2, cursor\n/);
    assert.deepEqual(f.starts(), []);
    const done = await f.launch(...options, ...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.match(done.output, /Done\. All of these agents are on the board: codex\n$/);
    const again = await f.launch(...options, ...CONFIRM);
    assert.equal(again.status, 4, again.output);
    assert.match(again.output, /All selected agents are on the board/);
    assert.deepEqual(f.starts(), ["codex"]);
    for (const seat of ["claude1", "claude2", "cursor"]) assert.deepEqual(f.record(seat), []);
    f.clean();
  });

  test("one Claude plan needs no second account or other providers", async t => {
    const f = fixture(t);
    const file = f.at("etc/zone-a.env");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^(CLAUDE_CONFIG_DIR_ACCT2|CODEX_CLOUD_ENV_ID)=.*\n/gm, ""));
    rmSync(f.at("bin/codex"));
    rmSync(f.at("etc/zone-a-cursor.env"));
    const done = await f.launch("--seats", "claude1", ...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.deepEqual(f.starts(), ["claude1"]);
    f.clean();
  });

  test("two seats start in launch order and a third can join later without restarting them", async t => {
    const f = fixture(t, { seatHost: false });
    const done = await f.launch("--seats", "codex,claude1", ...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.match(done.output, /Not starting: claude2, cursor\n/);
    assert.match(done.output, /Done\. All of these agents are on the board: claude1, codex\n$/);
    assert.deepEqual(f.starts(), ["claude1", "codex"]);
    const plan = await f.launch("--seats", "codex,claude1,claude2");
    assert.equal(plan.status, 1, plan.output);
    assert.match(plan.output, /Remove --seats and its list before using --replace\.[\s\S]*--replace claude2=none/);
    assert.deepEqual(f.starts(), ["claude1", "codex"]);
    const added = await f.launch("--replace", "claude2=none", ...CONFIRM);
    assert.equal(added.status, 0, added.output);
    assert.deepEqual(f.starts(), ["claude1", "codex", "claude2"]);
    f.clean();
  });

  test("naming all four seats starts the full team", async t => {
    const f = fixture(t);
    const done = await f.launch("--seats", SEATS.join(","), ...CONFIRM);
    assert.equal(done.status, 0, done.output);
    assert.doesNotMatch(done.output, /Not starting:/);
    assert.deepEqual(f.starts(), SEATS);
    f.clean();
  });
});

test("the plan names a missing cloud environment, and stops if other settings are saved", async t => {
  for (const [seat_defaults, status, text] of [
    [{ claude1: { environment: "env_example1" }, claude2: { effort: "high" } }, 1, /isn't ready\. No cloud environment is set for a Claude account\. Put its ID into seat_defaults/],
    [{}, 0, /claude2: no launch recorded [^\n]*\. Settings: the account's own\. Environment: not set, so Claude takes one from the account's list\n/],
  ]) {
    const f = fixture(t, { config: { seat_defaults } });
    const plan = await f.launch();
    assert.equal(plan.status, status, plan.output);
    assert.match(plan.output, text);
    // An option for one launch comes last, so it wins.
    const chosen = await f.launch("--claude1-environment", "env_typed1", "--claude2-environment", "env_typed2");
    assert.equal(chosen.status, 0, chosen.output);
    assert.match(chosen.output, /claude1: [^\n]*Environment: env_typed1\n {2}claude2: [^\n]*Environment: env_typed2\n/);
    assert.deepEqual(f.starts(), []);
  }
});

test("a session that hands over and reports offline is replaced without a text for the new one, also in a project started by hand", async t => {
  const byHand = {
    claude1: "session_by_hand_1", claude2: "session_by_hand_2",
    codex: FIRST.codex, cursor: "bc-" + FIRST.codex,
  };
  const agents = status => ({ cos: {}, ...Object.fromEntries(Object.entries(byHand).map(([seat, session_id]) =>
    [seat, { session_id, status: seat === "claude2" ? status : "idle", updated_at: 1_700_000_000_000 }])) });
  for (const [status, code] of [["offline", 0], ["idle", 3]]) {
    const f = fixture(t, { board: { agents: agents(status) } });
    // There's no launch record at all, so the option names the session on the board.
    const plan = await f.launch();
    assert.match(plan.output, new RegExp(`claude2: on the board as session_by_hand_2 \\(${status}, `));
    assert.match(plan.output, /--replace claude2=session_by_hand_2\n/);
    const before = f.events().length;
    const result = await f.launch("--replace", "claude2=session_by_hand_2", ...CONFIRM);
    assert.equal(result.status, code, result.output);
    assert.deepEqual(f.events().slice(before).filter(line => line.startsWith("start ")), ["start claude2"]);
    if (code) assert.match(result.output, /type: "Take over the claude2 seat\. Your session ID is session_claude2_1\./);
    else {
      assert.match(result.output, /claude2: on the board as session_claude2_1 \(idle[^]*Done\. All of these agents are on the board: claude2/);
      assert.doesNotMatch(result.output, /Take over/);
    }
  }
});

test("only the missing agents start if both Claude agents already work in the project", async t => {
  const running = { claude1: "session_by_hand_1", claude2: "session_by_hand_2" };
  const f = fixture(t, { board: { agents: { cos: {}, ...Object.fromEntries(Object.entries(running).map(([seat, session_id]) =>
    [seat, { session_id, status: "idle", updated_at: 1_700_000_000_000 }])) } } });
  // Without an option it starts nothing, because two of the four are there already.
  const refused = await f.launch(...CONFIRM);
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, /--replace codex=none\n {2}--replace cursor=none\n/);
  assert.deepEqual(f.starts(), []);
  const result = await f.launch("--replace", "codex=none", "--replace", "cursor=none", ...CONFIRM);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(f.starts(), ["codex", "cursor"]);
  assert.match((await f.launch()).output, /claude1: on the board as session_by_hand_1 [^]*claude2: on the board as session_by_hand_2 /);
});
