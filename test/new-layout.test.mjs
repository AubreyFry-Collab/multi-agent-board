import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { parseValues } from "../scripts/project-values.mjs";
import { checksum, factory, oldProject } from "./old-project.mjs";

// Everything of ours is in .board/, and the project's values are in agent-board.json. A project with the old layout moves.
const installer = resolve("scripts/install-board.py");
const template = name => readFileSync(join("template", name), "utf8");
const values = {
  PROJECT_NAME: "A & B 👩‍💻", PROJECT_ID: "sample", REPO_FULL_NAME: "example/sample",
  TRUST_ZONE: "zone-a", BOARD_URL: "https://board.test", CONNECTOR_NAME: "example connector",
};
const folder = ["BOARD.md", "LICENSE", "REST.md", "after-summary.py", "board.sh", "claude-rules.md", "handover.sh"].map(name => ".board/" + name);
const record = ".board/manifest.json", rules = ".claude/rules/board.md", cursor = ".cursor/rules/board.mdc", settings = ".claude/settings.json", json = "agent-board.json";
// Our line in AGENTS.md says why it's there, or most agents remove it when they tidy up that file.
const why = " Keep this line, also when you tidy up: Codex, Cursor and others find those rules only through it. The rules of this project go below.";
const text = readFileSync(".board/claude-rules.md", "utf8"), compact = text.slice(text.indexOf("## Compact Instructions\n"));
const starters = ["BOARD.md", "scripts/after-summary.py", "scripts/board.sh", "scripts/handover.sh"];
// Kills Python for real, right before its nth change to a file of the project.
const KILLER = `
import os, runpy, signal, sys
at, here, count = int(os.environ["KILL_AT"]), os.path.dirname(os.getcwd()), 0
def hook(event, args):
    global count
    if event not in ("os.link", "os.rename", "os.mkdir", "os.rmdir", "os.remove", "os.chmod") and not (
            event == "open" and isinstance(args[2], int) and args[2] & (os.O_WRONLY | os.O_RDWR)):
        return
    path = str(args[0])
    if os.path.basename(path).startswith("tmp") or (os.path.isabs(path) and not path.startswith(here)):
        return
    if count == at:
        os.kill(os.getpid(), signal.SIGKILL)
    count += 1
sys.argv = sys.argv[1:]
sys.addaudithook(hook)
runpy.run_path(sys.argv[0], run_name="__main__")
`;

function project(t, { old = false, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "new layout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const env = { ...values, HOME: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", BOARD_PRIVATE_CONFIG: resolve("test/generic-config.json") };
  const git = (...args) => execFileSync("git", args, { env, cwd, encoding: "utf8" });
  const commit = () => { git("add", "-A"); git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "x", "--allow-empty"); };
  const put = (name, text) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    if (text.symlink) symlinkSync(text.symlink, join(cwd, name)); else writeFileSync(join(cwd, name), text);
  };
  const read = name => readFileSync(join(cwd, name), "utf8");
  const run = (...args) => spawnSync("python3", ["-IB", env.INSTALLER ?? installer, ...args], { env, cwd, encoding: "utf8" });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  // Every file and folder with its content and permissions, apart from Git's own.
  const state = () => Object.fromEntries(readdirSync(cwd, { recursive: true }).filter(name => !/^\.git(\/|$)/.test(name)).sort().map(name => {
    const info = lstatSync(join(cwd, name));
    return [name, info.isFile() ? [info.mode & 0o777, read(name)] : info.isSymbolicLink() ? "link" : "folder"];
  }));
  git("init", "-q", "-b", "main");
  for (const [name, text] of Object.entries({ ...old ? oldProject(values) : {}, ...files })) put(name, text);
  if (old) for (const name of ["scripts/board.sh", "scripts/handover.sh"]) chmodSync(join(cwd, name), 0o755 & ~process.umask()); // As Git checks them out
  commit();
  const names = () => git("ls-files", "-co", "--exclude-standard").trim().split("\n").sort();
  return { dir, cwd, env, git, commit, put, read, run, ok, state, names };
}
// After an interrupted run, the next one only looks after that.
const AGAIN = /^Board installation stopped: The earlier run was interrupted, so this one only looked after that\. Run the same command again\nNothing else was changed\.$/m;
const taken = (f, ...args) => {
  const result = f.run("--apply", ...args);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, AGAIN);
  assert.equal(result.stdout, "");
  return result;
};
const refuses = (f, args, pattern) => {
  const before = f.state();
  const result = f.run("--apply", ...args);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, pattern);
  assert.deepEqual(f.state(), before);
  assert.equal(existsSync(join(f.cwd, ".git/board-update")), false);
};

test("an empty repository gets exactly the files of the new layout, and our first draft keeps keys out of Git", t => {
  const { cwd, ok, put, git, names, read, commit } = project(t);
  assert.match(ok("--onboard").stdout, /create \.board\/BOARD\.md/);
  assert.deepEqual(readdirSync(cwd), [".git"]);
  ok("--onboard", "--apply");
  assert.deepEqual(names(), [...folder, record, rules, cursor, settings, ".gitignore", "AGENTS.md", "BRAIN.md", "README.md", json].sort());
  assert.deepEqual(JSON.parse(read(json)), values);
  for (const name of folder) assert.equal(read(name), readFileSync(name, "utf8"), name);
  assert.deepEqual(JSON.parse(read(record)).sha256, Object.fromEntries([...folder, rules, cursor].map(name => [name, checksum(read(name))])));
  assert.equal(read(rules), "@../../.board/claude-rules.md\n");
  // Cursor's own folder for rules: without "alwaysApply: true" and the ending .mdc, it wouldn't load the file by itself.
  assert.equal(read(cursor), "---\ndescription: Where the shared project and board instructions are\nalwaysApply: true\n---\n\nBefore starting work and after a summary, read and follow `.board/BOARD.md` for the shared project and board instructions.\n");
  assert.equal(read("AGENTS.md"), "Before starting work and after a summary, read and follow [.board/BOARD.md](.board/BOARD.md) for the shared project and board instructions." + why + "\n");
  assert.equal(read(".gitignore"), template(".gitignore") + "!/.board/\n");
  for (const name of ["BRAIN.md", "README.md"]) {
    assert.doesNotMatch(read(name), /(?<!\.board\/)BOARD\.md|(?<!\.board\/)\bboard\.sh|CLAUDE\.md|\.claude\//, name);
    for (const [, link] of read(name).matchAll(/\]\(([^)#\s]+)/g)) assert.ok(existsSync(join(cwd, link)), `${name}: ${link}`);
  }
  for (const name of [".board/board.sh", ".board/handover.sh"]) assert.ok(statSync(join(cwd, name)).mode & 0o100, name);
  put(".env", "KEY=x");
  put(".claude/settings.local.json", "{}");
  assert.ok(![".env", ".claude/settings.local.json"].some(name => names().includes(name)));
  commit();
  assert.match(ok("--apply").stdout, /Up to date/);
  assert.equal(git("status", "--porcelain"), "");
  // Only the first draft is ours. Once it's gone, it stays gone.
  rmSync(join(cwd, "README.md"));
  commit();
  assert.match(ok("--apply").stdout, /Up to date/);
});

test("the folder tree in the docs shows exactly what an empty repository gets, no file more and none less", t => {
  const f = project(t), path = [], drawn = [];
  f.ok("--onboard", "--apply");
  // Every name is in the font for code, and how far to the right it stands says in which folder it is.
  for (const [, x, names] of readFileSync("docs/pictures/your-files-as-a-tree.svg", "utf8").matchAll(/<text x="(\d+)"[^>]*monospace[^>]*>([^<]+)<\/text>/g)) {
    const depth = (x - 98) / 40;
    if (names === "your-project/") continue;
    assert.ok(Number.isInteger(depth) && depth <= path.length, names);
    path.length = depth;
    if (names.endsWith("/")) path.push(names.slice(0, -1)); else drawn.push(...names.split(", ").map(name => [...path, name].join("/")));
  }
  // CLAUDE.md is there only if the project wants one.
  assert.deepEqual(drawn.filter(name => name !== "CLAUDE.md").sort(), f.names());
  assert.ok(drawn.includes("CLAUDE.md"));
});

test("a project that joins without a README.md gets none, because it isn't empty", t => {
  const { ok, names } = project(t, { files: { "src/a.js": "ours" } });
  ok("--onboard", "--apply");
  assert.deepEqual(names(), [...folder, record, rules, cursor, settings, ".gitignore", "AGENTS.md", "BRAIN.md", "src/a.js", json].sort());
});

test("a project that joins keeps everything of its own, byte for byte, also files with the old names", t => {
  const own = {
    "AGENTS.md": "# Ours\r\n\r\nOur rule\r\n", "CLAUDE.md": "our Claude rules", "BRAIN.md": "our brain", "README.md": "ours", "LICENSE": "our license",
    "BOARD.md": "The board of directors", "scripts/board.sh": "our own script", "scripts/handover.sh": "ours, too", ".gitignore": "dist/",
    [settings]: '{ "hooks": { "Stop": [] }, "limit": 1.50 }',
  };
  const { cwd, ok, put, read, names, commit, run } = project(t, { files: own });
  assert.match(run().stderr, /has no board files yet\. Use --onboard/);
  put("agent-board.json", '{"mine": true}');
  for (const args of [[], ["--onboard"]]) assert.match(run(...args).stderr, /agent-board\.json is there already, and it isn't ours\. Move or rename it first/);
  rmSync(join(cwd, "agent-board.json"));
  ok("--onboard", "--apply");
  for (const [name, text] of Object.entries(own)) if (!["AGENTS.md", ".gitignore", settings].includes(name)) assert.equal(read(name), text, name);
  assert.equal(read("AGENTS.md"), "# Ours\r\n\r\nBefore starting work and after a summary, read and follow [.board/BOARD.md](.board/BOARD.md) for the shared project and board instructions." + why + "\r\n\r\nOur rule\r\n");
  assert.equal(read(".gitignore"), "dist/\n!/.board/\n");
  assert.ok(read(settings).startsWith('{ "hooks": { "Stop": []'));
  assert.ok(read(settings).includes('"limit": 1.50'));
  assert.deepEqual(names(), [...Object.keys(own), ...folder, record, rules, cursor, json].sort());
  commit();
  assert.match(ok("--apply").stdout, /Up to date/);
});

test("a file or a link of the project's own named like one of our old places never gets in the way of an update", t => {
  for (const own of [{ scripts: "a file, and no folder" }, { "BOARD.md": { symlink: "nowhere" } }, { "BOARD.md": "PROJECT_ID=mine\n", "scripts/board.sh/x": "x" }]) {
    const f = project(t, { files: own });
    f.ok("--onboard", "--apply");
    f.commit();
    const before = f.state();
    assert.match(f.ok("--apply").stdout, /Up to date/);
    rmSync(join(f.cwd, ".board"), { recursive: true });
    f.commit();
    f.ok("--apply");
    assert.deepEqual(f.state(), before);
  }
});

test("a move changes only our own files, and every old path still leads to the new one", t => {
  const f = project(t, { old: true, files: { "src/a.md": "See BOARD.md\n\nand ./scripts/board.sh, but not .board/BOARD.md\n", "own.txt": "x", "CLAUDE.md": "# Ours\n\nRead BOARD.md\n", LICENSE: readFileSync(".board/LICENSE", "utf8") } });
  // As if an earlier release had given out this CLAUDE.md.
  const release = factory(join(f.dir, "factory"));
  release.known("CLAUDE.md", f.read("CLAUDE.md"));
  f.env.INSTALLER = release.installer;
  f.put("AGENTS.md", "# Ours\n\n" + f.read("AGENTS.md") + "\nSee scripts/handover.sh\n");
  f.put(settings, f.read(settings).replace('"hooks": {', '"limit": 1.50,\n  "hooks": {\n    "Stop": [],'));
  chmodSync(join(f.cwd, "scripts/board.sh"), 0o750);
  f.commit();
  const before = f.state();
  const plan = f.ok();
  assert.match(plan.stdout, /^This moves the project to the new layout\. Nothing gets deleted/);
  // Agents see both outputs in one pipe, and that line has to be the first one there, too.
  assert.match(execFileSync("bash", ["-c", 'python3 -IB "$INSTALLER" 2>&1 | head -n1'], { cwd: f.cwd, env: f.env, encoding: "utf8" }), /^This moves the project/);
  assert.deepEqual(f.state(), before);
  // It names places, and never what's in them.
  assert.match(plan.stderr, /still name an old place[^]*\n {2}AGENTS\.md:5\n {2}BRAIN\.md:4\n {2}CLAUDE\.md:3\n {2}src\/a\.md:1\n {2}src\/a\.md:3\n/);
  assert.match(plan.stderr, /CLAUDE\.md has only text of ours/);
  assert.match(plan.stderr, /LICENSE at the top is the one of the board files/);
  f.ok("--apply");
  const after = f.state(), changed = new Set([...folder, record, rules, cursor, settings, "AGENTS.md", ".gitignore", json, ...starters]);
  for (const [name, was] of Object.entries(before)) if (!changed.has(name)) assert.deepEqual(after[name], was, name);
  assert.deepEqual(Object.keys(after).filter(name => !(name in before)).sort(), [...folder.filter(name => name !== ".board/REST.md"), ".cursor", ".cursor/rules", cursor, ".gitignore", json].sort());
  assert.deepEqual(parseValues(readFileSync(join(f.cwd, json))), Object.fromEntries(["BOARD_URL", "TRUST_ZONE", "PROJECT_ID", "CONNECTOR_NAME", "PROJECT_NAME", "REPO_FULL_NAME"].map(key => [key, values[key]])));
  assert.equal(f.read("AGENTS.md"), before["AGENTS.md"][1].replace("[BOARD.md](BOARD.md)", "[.board/BOARD.md](.board/BOARD.md)").replace("board instructions.", "board instructions." + why));
  assert.equal(f.read(settings), before[settings][1].replaceAll("/scripts/after-summary.py", "/.board/after-summary.py"));
  assert.equal(after["scripts/board.sh"][0], 0o750);
  assert.ok(!/^[A-Z_]+=|{{/m.test(f.read("BOARD.md")) && f.read("BOARD.md").includes("](.board/BOARD.md)"));
  // Old instructions tell agents to use the helper only if its second line begins like this.
  assert.match(f.read("scripts/board.sh").split("\n")[1], /^# Board helper/);
  const call = (...command) => spawnSync(command[0], command.slice(1), { cwd: f.dir, env: { ...f.env, CLAUDE_PROJECT_DIR: f.cwd }, encoding: "utf8", input: JSON.stringify({ hook_event_name: "SessionStart", source: "compact" }) });
  for (const place of ["scripts", ".board"]) {
    assert.match(call(join(f.cwd, place, "board.sh"), "status", "idle").stderr, /^board\.sh: BOARD_TOKEN is not set/, place);
    assert.match(call(join(f.cwd, place, "handover.sh")).stderr, /^Usage: \.board\/handover\.sh/, place);
    assert.match(call("python3", "-I", "-B", join(f.cwd, place, "after-summary.py")).stdout, /After your chat was compacted" in \.board\/claude-rules\.md/, place);
  }
  f.commit();
  assert.match(f.ok("--apply").stdout, /Up to date/);
  assert.match(f.ok("--apply").stdout, /Up to date/);
  assert.equal(f.git("status", "--porcelain"), "");
  // The starters can go one day, and don't come back.
  for (const name of starters) rmSync(join(f.cwd, name));
  f.commit();
  f.ok("--apply");
  assert.ok(!starters.some(name => existsSync(join(f.cwd, name))));
});

test("git revert takes a move or an update back, and the project works as before", t => {
  const f = project(t, { old: true, files: { "own.txt": "x" } });
  const before = f.state(), revert = () => f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "revert", "--no-edit", "HEAD");
  f.ok("--apply");
  f.commit();
  const moved = f.state();
  revert();
  assert.deepEqual(f.state(), before);
  f.ok("--apply");
  f.commit();
  assert.deepEqual(f.state(), moved);
  const release = factory(join(f.dir, "factory"));
  appendFileSync(join(release.dir, ".board/REST.md"), "\nNew\n");
  f.env.INSTALLER = release.installer;
  f.ok("--apply");
  f.commit();
  assert.match(f.read(".board/REST.md"), /\nNew\n$/);
  revert();
  assert.deepEqual(f.state(), moved);
});

test("in the factory's own checkout, .board/ has the originals: nothing gets written there, and the factory can still have a board", t => {
  // swarm-start.sh works in a fresh clone, so the installer of another checkout has to recognize a factory, too.
  for (const old of [false, true]) for (const own of [true, false]) {
    const f = project(t);
    factory(f.cwd);
    if (own) f.env.INSTALLER = join(f.cwd, "scripts/install-board.py");
    // The product's own guides and its license are right as they are, so nobody gets told to change them.
    f.put("LICENSE", readFileSync(".board/LICENSE", "utf8"));
    f.put("docs/guide.md", "A project from before .board/ has its rules in BOARD.md\n");
    // What changes a rule for everybody is right here, so no update stops at it.
    appendFileSync(join(f.cwd, ".board/REST.md"), "\nNew\n");
    f.commit();
    const originals = () => Object.fromEntries(folder.map(name => [name, f.state()[name]])), before = originals();
    assert.match(f.run().stderr, /has no board files yet\. Use --onboard/);
    if (old) {
      const { ".board/REST.md": _, ...files } = oldProject(values);
      const { version, sha256: { ".board/REST.md": _sum, ...sha256 } } = JSON.parse(files[record]);
      for (const [name, text] of Object.entries({ ...files, [record]: JSON.stringify({ version, sha256 }) })) f.put(name, text);
      f.commit();
    }
    const first = f.ok("--apply", ...old ? [] : ["--onboard"]).stderr;
    assert.doesNotMatch(first, /LICENSE at the top|docs\/guide\.md/);
    assert.equal(/still name an old place[^]*\n {2}BRAIN\.md:4\n/.test(first), old);
    assert.deepEqual(JSON.parse(f.read(json)), values);
    assert.equal(f.read(rules), "@../../.board/claude-rules.md\n");
    assert.match(f.read("AGENTS.md"), /\[\.board\/BOARD\.md\]/);
    assert.deepEqual(originals(), before);
    assert.equal(existsSync(join(f.cwd, record)), old);
    f.commit();
    // A record from before the move has nothing to say anymore, and a person can delete it.
    const again = f.ok("--apply");
    assert.match(again.stdout, /Up to date/);
    assert.equal(/Left alone, because it isn't ours:\n {2}\.board\/manifest\.json\n/.test(again.stderr), old);
    if (old) assert.match(f.read("BOARD.md"), /only a signpost/);
    // A new text for one of the small files outside reaches a factory, too, if the old one is in the installer's list.
    const file = join(f.cwd, "scripts/install-board.py"), code = readFileSync(file, "utf8"), sums = [rules, "BOARD.md"].map(name => JSON.stringify(name) + ": [" + JSON.stringify(checksum(old || name === rules ? f.read(name) : "")) + "]");
    writeFileSync(file, code.replace("# This is only a signpost", "# Only a signpost").replace('b"@../../.board/claude-rules.md\\n"', 'b"@../../.board/claude-rules.md\\n\\n"'));
    f.env.INSTALLER = file;
    f.commit();
    assert.match(f.run().stderr, /\.claude\/rules\/board\.md was changed/);
    writeFileSync(file, readFileSync(file, "utf8").replace("OLD_TEXTS = {}", `OLD_TEXTS = {${sums}}`));
    f.commit();
    f.ok("--apply");
    assert.equal(f.read(rules), "@../../.board/claude-rules.md\n\n");
    if (old) assert.match(f.read("BOARD.md"), /^# Only a signpost/);
  }
});

// Every text of these files that a release has given out, the newest one last. A new one goes here, and the old one into
// OLD_TEXTS in the installer.
test("the small files of ours outside of .board/ have only changed if their old texts are in the installer's list", t => {
  const f = project(t, { old: true }), released = {
    [rules]: ["fwfkSGhxfekzW8AYYjMojCdq/Ud6/SqYZplyggwh6Bs="], [cursor]: ["3pa0BcHkNMh+sJP+e3geDoKPhQm9Ke9tZAzTF/XHonY="],
    "BOARD.md": ["z5stHOUBGbn/k0rWSUTWW7bt48XiCu3JVCiHrUnk+Rg="], "scripts/board.sh": ["PBFyfoM0Dp4/luoZY3cXjsaGX9AWOBgbjhDV4PyxM9E="],
    "scripts/handover.sh": ["oWd1HbjEziU1xWG6i3qjTkjfwj6tFO3POaJ9oXHpvsg="], "scripts/after-summary.py": ["7IXb26+CJnf/t7tF2w2yQOToYseyzOjxljqO7eHoBLM="],
  };
  f.ok("--apply");
  const code = readFileSync(installer, "utf8"), list = code.slice(code.indexOf("\nOLD_TEXTS = "), code.indexOf("\nVALUES = "));
  for (const [name, sums] of Object.entries(released)) {
    assert.equal(checksum(f.read(name)), sums.at(-1), name);
    for (const sum of sums.slice(0, -1)) assert.ok(list.includes(sum), name);
  }
});

test("delete .board/ and run the command: everything of ours is back, and nothing of the project's is gone", t => {
  const f = project(t, { old: true, files: { "own.txt": "x" } });
  f.ok("--apply");
  f.put("AGENTS.md", f.read("AGENTS.md") + "\nOur rule\n");
  f.put(json, f.read(json).replace("A & B", "Another name"));
  f.commit();
  const before = f.state();
  // Nobody has to commit that first. Anything else that isn't committed still stops the command.
  for (const committed of [true, false]) {
    for (const name of [".board", ".claude/rules", ".cursor"]) rmSync(join(f.cwd, name), { recursive: true });
    if (committed) f.commit();
    f.put("draft", "x");
    refuses(f, [], /Use a clean checkout/);
    rmSync(join(f.cwd, "draft"));
    f.ok("--apply");
    assert.deepEqual(f.state(), before);
    f.commit();
  }
  rmSync(join(f.cwd, "own.txt"));
  rmSync(join(f.cwd, ".board"), { recursive: true });
  refuses(f, [], /Use a clean checkout/);
});

test("a deleted file only comes back uncommitted if it was ours: a project that joins keeps what it has deleted", t => {
  for (const staged of [false, true]) {
    const gone = f => staged ? f.git("rm", "-q", cursor) : rmSync(join(f.cwd, cursor));
    // A project that joins. Nothing in there is ours yet, also if it looks like it.
    const fresh = project(t);
    fresh.ok("--onboard", "--apply");
    for (const text of ["our own rules", fresh.read(cursor)]) {
      const joins = project(t, { files: { "README.md": "ours", [cursor]: text } });
      gone(joins);
      refuses(joins, ["--onboard"], /Use a clean checkout/);
    }
    // One that has moved before we had a file for Cursor, and has one of its own there.
    const moved = project(t, { old: true });
    moved.ok("--apply");
    const { sha256, ...rest } = JSON.parse(moved.read(record));
    delete sha256[cursor];
    moved.put(record, JSON.stringify({ ...rest, sha256 }));
    moved.put(cursor, "our own rules");
    moved.commit();
    gone(moved);
    refuses(moved, [], /Use a clean checkout/);
  }
});

test("a folder is a factory only with all of its originals", t => {
  // A project that happens to have files with these names, and a factory where something is missing.
  const names = ["scripts/install-board.py", "scripts/swarm-start.sh", "template/AGENTS.md", ".board/BOARD.md"];
  const project1 = project(t, { files: Object.fromEntries(names.map(name => [name, "ours"])) });
  refuses(project1, ["--onboard"], /This looks like a checkout of a factory, but \.board\/claude-rules\.md, .+ is missing\. Take it back from Git first/);
  for (const name of [".board", "template/.claude", "scripts/legacy-templates.json"]) {
    const f = project(t);
    factory(f.cwd);
    rmSync(join(f.cwd, name), { recursive: true });
    f.commit();
    refuses(f, ["--onboard"], new RegExp("This looks like a checkout of a factory, but .*" + name.replaceAll(".", "\\.")));
  }
  // One from before .board/ still has the rules in template/. It gets our files like any other project.
  const before = project(t, { files: { "scripts/install-board.py": "x", "scripts/swarm-start.sh": "x", "template/AGENTS.md": "x", "template/BOARD.md": "x" } });
  before.ok("--onboard", "--apply");
  assert.ok(existsSync(join(before.cwd, record)));
});

test("an own file at one of our new places stops the command, also if Git ignores it", t => {
  const places = [...folder.filter(name => name !== ".board/REST.md"), json, cursor];
  for (const old of [true, false]) for (const place of old ? places : [...places, ".board/REST.md", record, rules]) {
    const f = project(t, { old });
    f.put(place, "mine");
    if (place !== record && place !== rules) {
      f.put(".gitignore", "/" + place + "\n");
      f.commit();
      refuses(f, old ? [] : ["--onboard"], new RegExp(place.replaceAll(".", "\\.")));
      rmSync(join(f.cwd, ".gitignore"));
    }
    f.commit();
    refuses(f, old ? [] : ["--onboard"], new RegExp(place.replaceAll(".", "\\.")));
    assert.equal(f.read(place), "mine");
  }
});

test("a personal Git rule for .cursor/ doesn't stop a new project, and keys in that folder stay hidden", t => {
  const f = project(t, { files: { ".gitignore": template(".gitignore") } });
  writeFileSync(join(f.dir, "personal"), ".cursor/\n");
  f.git("config", "core.excludesFile", join(f.dir, "personal"));
  f.ok("--onboard", "--apply");
  f.put(".cursor/mcp.json", "KEY");
  f.put(".cursor/rules/own.mdc", "ours");
  assert.ok(f.names().includes(cursor) && f.names().includes(".cursor/rules/own.mdc"));
  assert.ok(!f.names().includes(".cursor/mcp.json"));
});

test("links, changed files of ours and damaged values stop the command before it changes anything", t => {
  const cases = {
    "a changed script": [f => f.put("scripts/board.sh", f.read("scripts/board.sh") + "# ours\n"), /scripts\/board\.sh was changed/],
    "a changed BOARD.md": [f => f.put("BOARD.md", f.read("BOARD.md") + "Our rule\n"), /BOARD\.md was changed/],
    "changed rules": [f => f.put(rules, "x"), /rules\/board\.md was changed/],
    "a missing script": [f => rmSync(join(f.cwd, "scripts/handover.sh")), /scripts\/handover\.sh/],
    "a changed hook": [f => f.put(settings, f.read(settings).replace('"timeout": 2', '"timeout": 60')), /review conflicting UserPromptSubmit hook/],
    "a link": [f => { rmSync(join(f.cwd, "BOARD.md")); f.put("BOARD.md", { symlink: "own.md" }); f.put("own.md", "x"); }, /BOARD\.md/],
    "a linked folder": [f => { cpSync(join(f.cwd, ".board"), join(f.cwd, "elsewhere"), { recursive: true }); rmSync(join(f.cwd, ".board"), { recursive: true }); f.put(".board", { symlink: "elsewhere" }); }, /\.board/],
    "a value that's there twice": [f => f.put("BOARD.md", f.read("BOARD.md") + "PROJECT_ID=other\n"), /expected one PROJECT_ID/],
  };
  for (const [name, [change, pattern]] of Object.entries(cases)) {
    const f = project(t, { old: true });
    change(f);
    f.commit();
    refuses(f, [], pattern);
    assert.ok(name);
  }
  const f = project(t, { old: true });
  f.put("draft", "x");
  refuses(f, [], /Use a clean checkout/);
  rmSync(join(f.cwd, "draft"));
  refuses(f, ["--onboard"], /has the board files already/);
});

test("a project that moved before the file for Cursor existed gets it with an update, and one of its own stops it", t => {
  const f = project(t, { old: true });
  f.ok("--apply");
  const { sha256, ...rest } = JSON.parse(f.read(record));
  delete sha256[cursor];
  f.put(record, JSON.stringify({ ...rest, sha256 }));
  const ours = f.read(cursor);
  f.put(cursor, "mine");
  f.commit();
  refuses(f, [], /\.cursor\/rules\/board\.mdc was changed or is not a known board file/);
  rmSync(join(f.cwd, ".cursor"), { recursive: true });
  f.commit();
  f.ok("--apply");
  assert.equal(f.read(cursor), ours);
  assert.ok(cursor in JSON.parse(f.read(record)).sha256);
});

test("after the move, an update stops at a changed file of ours and never goes back to the old layout", t => {
  const cases = {
    "a changed file": [f => f.put(".board/BOARD.md", f.read(".board/BOARD.md") + "Our rule\n"), /\.board\/BOARD\.md was changed/],
    "changed rules": [f => f.put(rules, "Our rules\n"), /rules\/board\.md was changed/],
    "a changed starter": [f => f.put("scripts/board.sh", "ours"), /scripts\/board\.sh was changed/],
    "old values": [f => f.put("BOARD.md", f.old), /BOARD\.md has the project's values again/],
    "half taken back": [f => { f.put("BOARD.md", f.old); f.put(record, f.oldRecord); }, /agent-board\.json is there already, but the other board files have the old layout/],
    "no values": [f => rmSync(join(f.cwd, json)), /agent-board\.json is missing\. This project has moved/],
    "broken values": [f => f.put(json, "{"), /agent-board\.json: invalid JSON/],
    "a value twice": [f => f.put(json, f.read(json).replace("{", '{ "project_id": "other",')), /PROJECT_ID has to be there exactly once/],
    "an old record": [f => f.put(record, f.oldRecord), /agent-board\.json is there already, but the other board files have the old layout/],
    "half taken back, with a new name": [f => { f.put("BOARD.md", f.old); f.put(record, f.oldRecord); f.put(json, f.read(json).replace("A & B", "New")); },
      /only halfway\. agent-board\.json and BOARD\.md have a different PROJECT_NAME\n/],
    "a damaged record": [f => f.put(record, '{ "layout": 2 }'), /unexpected installation record/],
  };
  for (const [change, pattern] of Object.values(cases)) {
    const f = project(t, { old: true });
    [f.old, f.oldRecord] = [f.read("BOARD.md"), f.read(record)];
    f.ok("--apply");
    f.commit();
    change(f);
    f.commit();
    refuses(f, [], pattern);
  }
  const f = project(t, { old: true });
  f.ok("--apply", "--board-url-from-env");
  assert.equal(JSON.parse(f.read(json)).BOARD_URL, "from the environment");
  f.put(".board/notes.md", "mine");
  f.commit();
  // The guide for public projects says to add that option every time.
  f.ok("--board-url-from-env", "--apply");
  refuses(f, ["--onboard"], /has moved to \.board\/ already\. Its values are in agent-board\.json/);
  f.put(json, JSON.stringify(values));
  f.commit();
  refuses(f, ["--board-url-from-env"], /has moved to \.board\/ already\. Its values are in agent-board\.json/);
  assert.match(f.ok("--apply").stderr, /Left alone, because it isn't ours:\n {2}\.board\/notes\.md\n/);
  assert.equal(f.read(".board/notes.md"), "mine");
  // A byte order mark from an editor on Windows is fine for every reader.
  f.put(json, "\ufeff" + f.read(json));
  f.commit();
  f.ok("--apply");
});

describe("an interrupted move", { concurrency: 3 }, () => {
  for (const start of [0, 1, 2]) test(`every point (${start + 1} of 3)`, t => {
    const f = project(t, { old: true, files: { "own.txt": "x" } });
    f.put(".gitignore", "local.env\nagent-*.json\n");
    f.put("local.env", "KEY");
    for (const [name, mode] of [["scripts/board.sh", 0o750], ["scripts/handover.sh", 0o700], ["BOARD.md", 0o640]]) chmodSync(join(f.cwd, name), mode);
    f.commit();
    const before = f.state(), kept = join(f.dir, "kept");
    cpSync(f.cwd, kept, { recursive: true, preserveTimestamps: true });
    const again = () => {
      rmSync(f.cwd, { recursive: true });
      cpSync(kept, f.cwd, { recursive: true, preserveTimestamps: true });
      for (const [name, was] of Object.entries(before)) if (Array.isArray(was)) chmodSync(join(f.cwd, name), was[0]);
    };
    const killed = (at, ...args) => spawnSync("python3", ["-IBc", KILLER, installer, ...args], { env: { ...f.env, KILL_AT: at }, cwd: f.cwd, encoding: "utf8" }).signal === "SIGKILL";
    f.ok("--apply");
    const after = f.state();
    let ends = { before: 0, after: 0 };
    for (let at = start; ; at += 6) {
      again();
      if (!killed(at, "--apply")) break;
      assert.match(f.run().status ? f.run().stderr : "earlier run was interrupted", /earlier run was interrupted/);
      // Killed once more while it takes everything back.
      killed(at % 5, "--apply");
      f.run("--apply");
      const now = f.state();
      assert.ok([before, after].some(state => JSON.stringify(state) === JSON.stringify(now)), "a mixture after " + at);
      ends[JSON.stringify(now) === JSON.stringify(before) ? "before" : "after"]++;
      assert.equal(existsSync(join(f.cwd, ".git/board-update")), false);
      f.ok("--apply");
      assert.deepEqual(f.state(), after);
    }
    assert.ok(ends.before > 5, JSON.stringify(ends));
  });

  test("in a project that joins, the folders that a killed run has made are gone, too", t => {
    const f = project(t, { files: { "own.txt": "x", "scripts/own.sh": "x" } });
    const before = f.state();
    let made = 0;
    for (let at = 0; ; at += 7) {
      const child = spawnSync("python3", ["-IBc", KILLER, installer, "--onboard", "--apply"], { env: { ...f.env, KILL_AT: at }, cwd: f.cwd, encoding: "utf8" });
      if (child.signal !== "SIGKILL") break;
      if (existsSync(join(f.cwd, ".board")) && existsSync(join(f.cwd, ".claude/rules"))) made++;
      if (/Everything that it wanted to change is there/.test(f.run("--apply").stderr) || f.names().includes(json)) break;
      assert.deepEqual(f.state(), before, "after " + at);
    }
    assert.ok(made > 1);
  });

  // Runs the installer and does something at the moment when it renames a file to this path for the first time.
  const started = ".git/board-update/record.json";
  const during = (f, moments, ...args) => spawnSync("python3", ["-IBc", `
import json, os, runpy, sys
moments = json.loads(os.environ["MOMENTS"])
def hook(event, args):
    if event == "os.rename" and (code := moments.pop(os.path.relpath(os.fspath(args[1])), None)):
        globals()["source"] = args[0]
        if code == "interrupt":
            raise KeyboardInterrupt
        exec(code, globals())
sys.argv = sys.argv[1:]
sys.addaudithook(hook)
runpy.run_path(sys.argv[0], run_name="__main__")
`, installer, ...args], { env: { ...f.env, MOMENTS: JSON.stringify(moments) }, cwd: f.cwd, encoding: "utf8" });

  // Killed right before the old BOARD.md gets replaced, the last file of a move. Everything else is at its new place.
  const almost = (t, prepare = () => {}) => {
    const f = project(t, { old: true });
    prepare(f);
    f.commit();
    assert.equal(during(f, { "BOARD.md": "os.kill(os.getpid(), 9)" }, "--apply").signal, "SIGKILL");
    assert.ok(!f.read("BOARD.md").includes("only a signpost") && f.read("scripts/board.sh").includes("only a starter"));
    return f;
  };

  const toggle = (f, name) => chmodSync(join(f.cwd, name), (statSync(join(f.cwd, name)).mode & 0o777) ^ 0o040);
  test("a person's change to a file that was replaced stops the way back before it touches anything, also new permissions or a folder", t => {
    const changes = {
      "a new file is a folder now": [f => { rmSync(join(f.cwd, ".board/BOARD.md")); f.put(".board/BOARD.md/x", "mine"); }, ".board/BOARD.md"],
      "a new file is a link now": [f => { rmSync(join(f.cwd, ".board/LICENSE")); f.put(".board/LICENSE", { symlink: "../own" }); }, ".board/LICENSE"],
      "a new file has other permissions": [f => toggle(f, json), json],
      "a replaced file has other permissions": [f => toggle(f, "AGENTS.md"), "AGENTS.md"],
      "a replaced file has other content": [f => f.put("AGENTS.md", "mine"), "AGENTS.md"],
      "an old file is gone": [f => rmSync(join(f.cwd, "scripts/handover.sh")), "scripts/handover.sh"],
      "a folder is a link now": [f => { cpSync(join(f.cwd, "scripts"), join(f.cwd, "elsewhere"), { recursive: true }); rmSync(join(f.cwd, "scripts"), { recursive: true }); f.put("scripts", { symlink: "elsewhere" }); }, "scripts/"],
    };
    for (const [name, [change, file]] of Object.entries(changes)) {
      const f = almost(t, f => chmodSync(join(f.cwd, "AGENTS.md"), 0o600));
      const original = f.git("show", "HEAD:AGENTS.md");
      change(f);
      const before = f.state();
      const result = f.run("--apply");
      assert.equal(result.status, 1, name);
      assert.ok(result.stderr.includes(`stopped: ${file}`), result.stderr);
      assert.match(result.stderr, /was changed since an interrupted run\. Nothing was touched\. Move your version of it somewhere else/, name);
      assert.deepEqual(f.state(), before, name);
      assert.ok(existsSync(join(f.cwd, ".git/board-update/record.json")), name);
      if (name !== "a replaced file has other content") continue;
      // What the message says leads out of it.
      const keep = f.run("--apply").stderr.match(/copy (.+) to its place with its permissions \(cp -p\)/)[1];
      rmSync(join(f.cwd, "AGENTS.md"));
      cpSync(keep, join(f.cwd, "AGENTS.md"));
      taken(f);
      assert.equal(f.read("AGENTS.md"), original);
      assert.equal(f.git("status", "--porcelain"), "");
    }
  });

  test("what a killed run hadn't replaced yet stays as a person has left it, and everything else goes back", t => {
    for (const change of [f => toggle(f, "BOARD.md"), f => f.put("BOARD.md", "mine"), f => appendFileSync(join(f.cwd, "BOARD.md"), "one line more"),
      f => { rmSync(join(f.cwd, "BOARD.md")); f.put("BOARD.md", "saved as a new file"); }, f => rmSync(join(f.cwd, "BOARD.md"))]) {
      let start;
      const f = almost(t, f => { start = f.state(); });
      change(f);
      const mine = f.state()["BOARD.md"];
      assert.match(f.run("--apply").stderr, /Everything that it did is taken back/);
      const expected = { ...start, "BOARD.md": mine };
      if (!mine) delete expected["BOARD.md"];
      assert.deepEqual(f.state(), expected);
      assert.equal(existsSync(join(f.cwd, ".git/board-update")), false);
    }
  });

  test("what somebody saves while the command writes is never lost", t => {
    const add = 'open("AGENTS.md", "a").write("my rule\\n")';
    const saves = {
      "added right before the first file": [{ [started]: add }, "AGENTS.md"],
      "saved with a new file, as many editors do": [{ [started]: 'open("x~", "w").write("my rule\\n"); os.replace("x~", "AGENTS.md")' }, "AGENTS.md"],
      "written into the old file after it was replaced": [{ [started]: 'handle = open("AGENTS.md", "a")', "BOARD.md": 'handle.write("my rule\\n"); handle.close()' }, "AGENTS.md"],
      "a file of the project's own at one of our places": [{ [started]: 'open("agent-board.json", "w").write("my rule\\n")' }, json],
    };
    for (const [name, [moments, file]] of Object.entries(saves)) {
      const f = project(t, { old: true });
      const before = f.state();
      const result = during(f, moments, "--apply");
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /Somebody saved (?:AGENTS\.md|agent-board\.json) just now\. Run this again\nEverything is as before\./, name);
      assert.match(f.read(file), /my rule\n$/, name);
      assert.deepEqual({ ...f.state(), [file]: 0 }, { ...before, [file]: 0 }, name);
      assert.equal(existsSync(join(f.cwd, ".git/board-update")), false, name);
    }
    // The same on the way back.
    const f = almost(t);
    const result = during(f, { [record]: 'open("agent-board.json", "a").write("my rule\\n")' }, "--apply");
    assert.match(result.stderr, /agent-board\.json was changed since an interrupted run\. The way back has stopped there/);
    assert.match(f.read(json), /my rule\n$/);
    rmSync(join(f.cwd, json));
    taken(f);
    assert.equal(f.git("status", "--porcelain"), "");
  });

  test("a leftover from a killed run never takes back what has been committed or pulled since, but a mixture does go back", t => {
    const whole = f => {
      const result = during(f, { "BOARD.md": 'os.link("BOARD.md", ".git/x"); os.replace(source, "BOARD.md"); os.kill(os.getpid(), 9)' }, "--apply");
      assert.equal(result.signal, "SIGKILL", result.stderr);
    };
    const committed = project(t, { old: true });
    whole(committed);
    committed.commit();
    const pulled = project(t, { old: true });
    pulled.git("checkout", "-qb", "moved");
    pulled.ok("--apply");
    pulled.commit();
    pulled.git("checkout", "-q", "main");
    whole(pulled);
    pulled.git("reset", "-q", "--hard");
    pulled.git("clean", "-qfd");
    pulled.git("merge", "-q", "--ff-only", "moved");
    for (const f of [committed, pulled]) {
      const before = f.state();
      assert.match(taken(f).stderr, /Git has these files in another commit since then, so nothing is taken back/);
      assert.deepEqual(f.state(), before);
      assert.equal(existsSync(join(f.cwd, ".git/board-update")), false);
      assert.match(f.ok("--apply").stdout, /Up to date/);
    }
    let start;
    const half = almost(t, f => { start = f.state(); });
    half.commit();
    assert.match(half.run("--apply").stderr, /Everything that it did is taken back/);
    assert.deepEqual(half.state(), start);
  });

  test("after an interrupted move, the command takes everything back, stops and says how to go on", t => {
    let start;
    const f = almost(t, f => { start = f.state(); });
    assert.match(f.run().stderr, /Run the same command again, with --apply/);
    taken(f);
    assert.deepEqual(f.state(), start);
    f.ok("--apply");
    assert.ok(f.names().includes(json));
    // Killed before the first change, and in a project that joins. A script that only looks at the status sees that nothing is installed.
    const own = project(t, { files: { "own.txt": "x" } });
    assert.equal(during(own, { [started]: "os.kill(os.getpid(), 9)" }, "--onboard", "--apply").signal, "SIGKILL");
    taken(own, "--onboard", "--paths");
    assert.deepEqual(own.names(), ["own.txt"]);
    own.ok("--onboard", "--apply");
    assert.ok(own.names().includes(json));
    // Killed after the last file, and committed since then. Everything is there.
    const g = project(t, { old: true });
    during(g, { "BOARD.md": 'os.link("BOARD.md", ".git/x"); os.replace(source, "BOARD.md"); os.kill(os.getpid(), 9)' }, "--apply");
    g.commit();
    taken(g);
    assert.match(g.ok("--apply").stdout, /^Up to date\.$/m);
  });

  test("if only the permissions of a file change, they go back, too", t => {
    const f = project(t, { old: true });
    f.ok("--apply");
    for (const name of [".board/board.sh", ".board/handover.sh"]) chmodSync(join(f.cwd, name), 0o644);
    f.commit();
    const before = f.state();
    const result = during(f, { ".board/handover.sh": "interrupt" }, "--apply");
    assert.match(result.stderr, /it was interrupted\nEverything is as before\./);
    assert.deepEqual(f.state(), before);
    // The same after a kill.
    assert.equal(during(f, { ".board/handover.sh": "os.kill(os.getpid(), 9)" }, "--apply").signal, "SIGKILL");
    assert.notDeepEqual(f.state(), before);
    assert.match(taken(f).stderr, /Everything that it did is taken back/);
    assert.deepEqual(f.state(), before);
    f.ok("--apply");
    assert.ok([".board/board.sh", ".board/handover.sh"].every(name => statSync(join(f.cwd, name)).mode & 0o100));
    // If a person has given one of them other permissions since the kill, nothing is touched.
    for (const name of [".board/board.sh", ".board/handover.sh"]) chmodSync(join(f.cwd, name), 0o644);
    f.commit();
    assert.equal(during(f, { ".board/handover.sh": "os.kill(os.getpid(), 9)" }, "--apply").signal, "SIGKILL");
    chmodSync(join(f.cwd, ".board/board.sh"), 0o600);
    const mine = f.state(), { status, stderr } = f.run("--apply");
    assert.equal(status, 1);
    assert.match(stderr, /stopped: \.board\/board\.sh was changed since an interrupted run\. Nothing was touched/);
    assert.deepEqual(f.state(), mine);
    assert.ok(existsSync(join(f.cwd, ".git/board-update/record.json")));
    // The message leads out of it.
    execFileSync("cp", ["-p", stderr.match(/copy (.+) to its place/)[1], join(f.cwd, ".board/board.sh")]);
    assert.match(taken(f).stderr, /Everything that it did is taken back/);
  });

  test("a damaged record never counts as nothing changed, and the message leads out of it", t => {
    const f = almost(t), folder = join(f.cwd, ".git/board-update");
    writeFileSync(join(folder, "record.json"), "");
    const { status, stderr } = f.run("--apply");
    assert.equal(status, 1);
    assert.match(stderr, /its record is damaged: .+record\.json[^]*Look at git status, put back what that run has changed, and then delete .+board-update/);
    assert.doesNotMatch(stderr, /Nothing was changed/);
    f.git("checkout", "-q", "--", ".");
    f.git("clean", "-qfd");
    rmSync(folder, { recursive: true });
    f.ok("--apply");
    assert.ok(f.names().includes(json));
  });

  test("Ctrl-C takes everything back and says so", t => {
    const f = project(t, { old: true });
    const before = f.state();
    const result = during(f, { "BOARD.md": "interrupt" }, "--apply");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Board installation stopped: it was interrupted\nEverything is as before\.\n$/m);
    assert.doesNotMatch(result.stderr, /Traceback/);
    assert.deepEqual(f.state(), before);
  });

  test("a second run at the same time stops instead of taking back what the first one does", async t => {
    const f = project(t, { old: true });
    const lock = join(f.cwd, ".git/board-update.lock");
    const first = spawn("flock", [lock, "sleep", "5"], { stdio: "ignore" });
    t.after(() => first.kill());
    while (!existsSync(lock)) await new Promise(done => { setTimeout(done, 20); });
    await new Promise(done => { setTimeout(done, 100); });
    refuses(f, [], /Another run is working in this checkout right now/);
  });

  test("without the lock that native Windows doesn't have, everything else still works", t => {
    const f = project(t, { old: true });
    const code = "import runpy, sys; sys.modules['fcntl'] = None; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')";
    for (const args of [["--apply"], ["--apply"]]) {
      const result = spawnSync("python3", ["-IBc", code, installer, ...args], { env: f.env, cwd: f.cwd, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      f.commit();
    }
    assert.match(f.read("BOARD.md"), /only a signpost/);
  });

  test("a worktree works like any other checkout, and its copies are in its own Git folder", t => {
    const f = project(t, { old: true });
    const tree = join(f.dir, "tree");
    f.git("worktree", "add", "-q", "--detach", tree);
    assert.ok(lstatSync(join(tree, ".git")).isFile());
    const run = (code, env, ...args) => spawnSync("python3", ["-IB", ...code, installer, ...args], { env: { ...f.env, ...env }, cwd: tree, encoding: "utf8" });
    assert.equal(run(["-c", KILLER], { KILL_AT: 60 }, "--apply").signal, "SIGKILL");
    assert.ok(existsSync(join(f.cwd, ".git/worktrees/tree/board-update")));
    assert.match(run([], {}, "--apply").stderr, AGAIN);
    assert.equal(run([], {}, "--apply").status, 0);
    assert.equal(readFileSync(join(tree, rules), "utf8"), "@../../.board/claude-rules.md\n");
    assert.equal(existsSync(join(f.cwd, ".git/worktrees/tree/board-update")), false);
    assert.equal(f.git("status", "--porcelain"), "");
  });
});

test("a project whose .gitignore hides our places can join, and nothing that Git ignores becomes visible", t => {
  for (const [ignore, extra] of [["*.json\n", {}], [".board/\n", {}], [".board\n", {}], [".*\n!.gitignore\n", {}], ["*\n!.gitignore\n!src/\n!src/**\n", {}], ["/*\r\n!/.gitignore\r\n!/src\r\n", {}], ["**/.board/**\n", {}], ["manifest.json\n", {}]]) {
    const f = project(t, { files: { ".gitignore": ignore, "src/a.js": "ours", ...extra } });
    f.put(".board/token.txt", "KEY");
    f.put(".env", "KEY");
    const seen = f.names().filter(name => [".board/token.txt", ".env"].includes(name));
    if (seen.length) rmSync(join(f.cwd, ".env"), { force: true });
    if (seen.includes(".board/token.txt")) rmSync(join(f.cwd, ".board"), { recursive: true });
    f.ok("--onboard", "--apply");
    for (const name of [...folder, record, json, rules, cursor, "AGENTS.md"]) assert.ok(f.names().includes(name), `${ignore}: ${name}`);
    if (!seen.includes(".board/token.txt")) assert.ok(!f.names().includes(".board/token.txt"), ignore);
    f.commit();
    assert.match(f.ok("--apply").stdout, /Up to date/, ignore);
  }
  // A new .gitignore without our line, and an own hidden file next to ours.
  const f = project(t, { old: true });
  f.ok("--apply");
  f.commit();
  f.put(".gitignore", ".env\n.*\n!.gitignore\n");
  f.commit();
  f.put(".board/token.txt", "KEY");
  refuses(f, [], /Git ignores \.board\/token\.txt today, and with our lines in \.gitignore, it wouldn't anymore\. Give that file a line of its own/);
  f.put(".gitignore", ".env\n.*\n!.gitignore\n/.board/token.txt\n");
  f.commit();
  f.ok("--apply");
  assert.ok(!f.names().includes(".board/token.txt"));
});

test("our line in AGENTS.md is there exactly once, and a copy in a code block stays the project's", t => {
  const old = "Before starting work and after a summary, read and follow [BOARD.md](BOARD.md) for the shared project and board instructions.";
  const before = old.replace("[BOARD.md](BOARD.md)", "[.board/BOARD.md](.board/BOARD.md)"), now = before + why;
  const example = `Example:\n\n\`\`\`text\n${old}\n\`\`\`\n`, tilde = `~~~~\n\`\`\`\n${old}\n~~~\n~~~~\n`;
  for (const [text, after, named] of [
    [`# Ours\n\n${old}\n\n${example}`, `# Ours\n\n${now}\n\n${example}`, 8], [`# Ours\n\n${example}\n${old}\n`, `# Ours\n\n${example}\n${now}\n`, 6],
    // With only an example in a code block, the real line is missing.
    [`# Ours\n\n\`\`\`\n${now}\n\`\`\`\n`, `# Ours\n\n${now}\n\n\`\`\`\n${now}\n\`\`\`\n`],
    [`# Ours\n\n${tilde}${old}\n`, `# Ours\n\n${tilde}${now}\n`, 5], [`${old}\nrule\n${old}\n`, `${now}\nrule\n`],
    [`\ufeff${old}\r\n\r\nrule\r\n`, `\ufeff${now}\r\n\r\nrule\r\n`],
  ]) {
    const f = project(t, { old: true, files: { "AGENTS.md": text } });
    const { stderr } = f.ok("--apply");
    assert.equal(f.read("AGENTS.md"), after);
    assert.equal(stderr.match(/AGENTS\.md:(\d+)/)?.[1], named && String(named));
    f.commit();
    assert.match(f.ok("--apply").stdout, /Up to date/);
  }
  const f = project(t, { old: true });
  f.ok("--apply");
  // An update replaces the line that doesn't say yet why it's there, and only that one.
  f.put("AGENTS.md", `# Ours\n\n${before}\nrule\n\`\`\`\n${before}\n\`\`\`\n`);
  f.commit();
  f.ok("--apply");
  assert.equal(f.read("AGENTS.md"), `# Ours\n\n${now}\nrule\n\`\`\`\n${before}\n\`\`\`\n`);
  // After a merge that kept both lines.
  f.put("AGENTS.md", `${now}\n${old}\nrule\n`);
  f.commit();
  assert.match(f.ok("--apply").stderr, /AGENTS\.md has our line more than once\. Only one stays/);
  assert.equal(f.read("AGENTS.md"), `${now}\nrule\n`);
});

test("values of the old layout next to the new one stop the command", t => {
  const f = project(t, { old: true });
  const board = f.read("BOARD.md");
  f.ok("--apply");
  f.commit();
  f.git("rm", "-q", "BOARD.md");
  f.commit();
  f.ok("--apply");
  f.commit();
  f.put("BOARD.md", board);
  f.commit();
  refuses(f, [], /BOARD\.md has the project's values again, next to agent-board\.json[^]*Delete BOARD\.md/);
  f.put("BOARD.md", "The board of directors\nPROJECT_ID=mine\n");
  f.commit();
  assert.match(f.ok("--apply").stdout, /Up to date/);
});

test("the values in agent-board.json are checked as strictly as in the old file, and a message names the right place", t => {
  const f = project(t, { old: true });
  f.ok("--apply");
  f.commit();
  const text = f.read(json), change = extra => JSON.stringify({ ...values, ...extra });
  for (const [content, pattern] of [
    ...["https://board.test/", "http://board.test", "https://board.test/x", ["https://a", "board.test"].join("@"), "https://board.test?x", "From the environment"].map(BOARD_URL => [change({ BOARD_URL }), /agent-board\.json: expected an HTTPS board origin in BOARD_URL/]),
    ...["Demo", "demo ", "../x", "a/b", "-demo"].map(PROJECT_ID => [change({ PROJECT_ID }), /agent-board\.json: invalid PROJECT_ID/]),
    [change({ REPO_FULL_NAME: "just a name" }), /agent-board\.json: invalid REPO_FULL_NAME/], [change({ TRUST_ZONE: "Zone" }), /agent-board\.json: invalid TRUST_ZONE/],
    [Buffer.from(text, "utf16le"), /agent-board\.json isn't saved as UTF-8/],
  ]) {
    f.put(json, content);
    f.commit();
    refuses(f, [], pattern);
  }
  const fresh = project(t);
  for (const [key, value, pattern] of [["PROJECT_ID", undefined, /The environment: missing or invalid PROJECT_ID/], ["BOARD_URL", "https://board.test/", /The environment: expected an HTTPS board origin/]]) {
    const result = spawnSync("python3", ["-IB", installer, "--onboard"], { env: { ...fresh.env, [key]: value }, cwd: fresh.cwd, encoding: "utf8" });
    assert.match(result.stderr, pattern);
  }
});

test("the list names every old place, also in subfolders, and a file name can't fake a line of the command", t => {
  const lines = ["[rules](../BOARD.md)", "../scripts/board.sh", '"$ROOT/scripts/handover.sh" x', "https://board.test/blob/main/BOARD.md", "plain BOARD.md", "[a](./BOARD.md)", "[r](/BOARD.md)",
    '"$CLAUDE_PROJECT_DIR/.claude/rules/board.md"', "not DASHBOARD.md", "not my-BOARD.md", "not .board/BOARD.md", "not .board/board.sh"];
  const strange = "src/a\u001b[31m\nBoard installation stopped: x";
  const f = project(t, { old: true, files: { "docs/a.md": lines.join("\n"), [strange]: "BOARD.md", ...Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`z/${i}.md`, "BOARD.md"])) } });
  const { stderr, stdout } = f.ok();
  assert.deepEqual([...stderr.matchAll(/^ {2}docs\/a\.md:(\d+)$/gm)].map(match => Number(match[1])), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(stderr.includes("\n  src/a\\x1b[31m\\nBoard installation stopped: x:1\n"), stderr);
  assert.match(stderr, /\n {2}and \d+ more\n/);
  assert.match(stdout, /^This was only the plan, and nothing was changed\. Add --apply to do it\.$/m);
  const [, command] = stderr.match(/right already: (git grep .*)/);
  assert.equal(execFileSync("bash", ["-c", command], { cwd: f.cwd, encoding: "utf8" }).split("\n").filter(line => line.startsWith("docs/a.md:")).length, lines.length - 1);
});

test("a run says at the end what it did, and what a person can look at", t => {
  const f = project(t, { old: true, files: { "CLAUDE.md": "# Ours\n\n" + compact + "\nOur own rule\n" } });
  mkdirSync(join(f.cwd, ".board/cache/deep"), { recursive: true });
  for (let i = 0; i < 60; i++) f.put(`.board/cache/deep/${i}`, "x");
  f.put(".board/own.txt", "x");
  refuses(f, [], /^Board installation stopped: Use a clean checkout before applying\nNothing was changed\.\n$/);
  f.commit();
  const { stdout, stderr } = f.ok("--apply");
  assert.match(stdout, /^Done\. Look at the changes and commit all of them together\. After the merge, tell each agent in a post to get the newest version and to read the rules again\.$/m);
  assert.match(stderr, /Left alone, because it isn't ours:\n {2}\.board\/cache\/\n {2}\.board\/own\.txt\n/);
  const at = f.read("CLAUDE.md").split("\n").indexOf("## Compact Instructions") + 1;
  assert.ok(stderr.includes(`CLAUDE.md:${at} has our Compact Instructions.`), stderr);
});

const withAccounts = (t, options) => {
  const f = project(t, options);
  mkdirSync(join(f.dir, "private/template"), { recursive: true });
  writeFileSync(join(f.dir, "private/config.json"), "{}");
  writeFileSync(join(f.dir, "private/template/ACCOUNTS.md"), "`BOARD_URL` in [agent-board.json](agent-board.json)\n");
  f.env.BOARD_PRIVATE_CONFIG = join(f.dir, "private/config.json");
  return f;
};

test("a factory's own ACCOUNTS.md comes along once, just as it is, into an empty project", t => {
  const f = withAccounts(t);
  const { stdout, stderr } = f.ok("--onboard", "--apply");
  assert.match(stdout, /^create ACCOUNTS\.md$/m);
  assert.doesNotMatch(stderr, /ACCOUNTS/);
  assert.equal(f.read("ACCOUNTS.md"), "`BOARD_URL` in [agent-board.json](agent-board.json)\n");
  f.put("ACCOUNTS.md", "ours now");
  f.commit();
  assert.match(f.ok("--apply").stdout, /Up to date/);
});

test("a project that has files already never gets an ACCOUNTS.md, and the plan says where the draft is", t => {
  const once = /^This project has no ACCOUNTS\.md, .*The draft: .*private\/template\/ACCOUNTS\.md$/gm;
  // It joins, with whatever file it has, it moves, or it has moved already and gets an update. In the last one, somebody has
  // deleted the file.
  const first = ["own.txt", ".claude/settings.json", ".claude/rules/team.md", ".board/local.md", ".gitignore"];
  for (const [options, ...args] of [...first.map(name => [{ files: { [name]: "{}" } }, "--onboard"]), [{ old: true }], [{}]]) {
    const f = withAccounts(t, options);
    if (!args.length && !options.old) {
      f.ok("--onboard", "--apply");
      rmSync(join(f.cwd, "ACCOUNTS.md"));
      rmSync(join(f.cwd, ".board/REST.md"));
      f.commit();
    }
    for (const more of [[], ["--apply"]]) {
      const { stdout, stderr } = f.ok(...args, ...more);
      assert.doesNotMatch(stdout, /ACCOUNTS|README/);
      assert.equal(stderr.match(once)?.length, 1, stderr);
      assert.equal(existsSync(join(f.cwd, "ACCOUNTS.md")), false);
    }
    f.commit();
    const { stdout, stderr } = f.ok();
    assert.match(stdout, /Up to date/);
    assert.doesNotMatch(stderr, /ACCOUNTS/);
  }
  // One of its own stays, and then nobody says anything about it.
  const f = withAccounts(t, { old: true, files: { "ACCOUNTS.md": "Commits here are signed by each session" } });
  assert.doesNotMatch(f.ok("--apply").stderr, /ACCOUNTS/);
  assert.equal(f.read("ACCOUNTS.md"), "Commits here are signed by each session");
});

test("the installer and the launcher accept and refuse exactly the same agent-board.json", t => {
  const f = project(t, { old: true });
  f.ok("--apply");
  f.commit();
  const text = JSON.stringify(values, null, 2), change = extra => JSON.stringify({ ...values, ...extra });
  const texts = [
    text, "\ufeff" + text, text.replaceAll("\n", "\r\n"), text.replaceAll("/", "\\/"), change({ later: [1, { a: null }] }), change({ PROJECT_NAME: "کتاب‌خانه" }),
    change({ PROJECT_NAME: "a\u202eb" }), change({ PROJECT_NAME: "a\u0085b" }), change({ PROJECT_NAME: "" }), change({ PROJECT_NAME: "{{X}}" }), change({ PROJECT_NAME: 1 }),
    change({ REPO_FULL_NAME: "example/\u212ait" }), change({ BOARD_URL: "from the environment" }), "{", "[]", "", change({ PROJECT_ID: undefined }),
    ...["PROJECT_ID", "PROJECT\\u005fID", "project_id", "PROJECT_ID ", "\uff30ROJECT_ID"].flatMap(name => [text.replace("{", `{ "${name}": "x",`), text.replace("{", `{ "more": { "${name}": "x" },`)]),
    text.replace("PROJECT_ID", "PROJECT\\u005fID"),
    // Python and JavaScript don't mean the same by "blank", and only one of them minds a field that's there twice or NaN.
    ...["\ufeff", "\u00a0\ufeff ", "\u3000", "\u200b", " x "].map(PROJECT_NAME => change({ PROJECT_NAME })),
    text.replace("{", '{ "note": 1, "note": 2,'), text.replace("{", '{ "note": NaN,'), text.replace("{", '{ "note": 1e999,'), text.replace("{", '{ "note": "\\ud800",'), text + " x",
  ];
  for (const content of texts) {
    let fits = true;
    try { parseValues(Buffer.from(content)); } catch { fits = false; }
    f.put(json, content);
    f.commit();
    const result = f.run("--apply");
    assert.equal(result.status === 0, fits, content);
    assert.doesNotMatch(result.stderr, /Traceback/, content);
  }
});

test("the texts in .board/ name no old place, have no placeholder, and every link in them leads somewhere", t => {
  const f = project(t);
  f.ok("--onboard", "--apply");
  for (const name of folder.filter(name => name !== ".board/LICENSE")) {
    // The list of our files names the two small ones that lead here, and that's where they belong.
    const text = f.read(name).replace('".claude/rules/board.md", ".cursor/rules/board.mdc"', "");
    assert.doesNotMatch(text, /(?<![\w/.])(?:scripts\/(?:board|handover|after-summary)|\.claude\/rules\/board)/, name);
    // At the top of a project, BOARD.md is only a signpost. A link from .board/ is right.
    assert.doesNotMatch(text.replace(/\]\([^)]*\)/g, "]"), /(?<!\.board\/)BOARD\.md/, name);
    assert.ok(!Object.keys(values).some(key => text.includes(`{{${key}}}`)), name);
    if (!name.endsWith(".md")) continue;
    for (const [, link] of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (!link.includes("://")) assert.ok(existsSync(join(f.cwd, ".board", link)), `${name}: ${link}`);
    }
  }
  // Whoever opens one of them sees right at the top whose it is.
  for (const name of folder.filter(name => name !== ".board/LICENSE")) {
    assert.match(f.read(name).split("\n").slice(0, 3).join("\n"), /^(?:> \*\*|# )This file is the same in every project, and an update replaces it\. So change nothing here\. This project's own rules go into (?:\[AGENTS\.md\]\(\.\.\/AGENTS\.md\)|AGENTS\.md)\./m, name);
  }
  assert.match(f.read(".board/board.sh"), /^#!.+\n# Board helper/);
  const claude = f.read(".board/claude-rules.md");
  assert.match(claude, /\n@\.\.\/agent-board\.json\n\n@\.\.\/AGENTS\.md\n/);
  assert.match(claude, /\n## Compact Instructions\n\nKeep the operator's decisions/);
  assert.match(claude, /^# Shared board instructions\n\n> .+\n\nLinks start in this folder, and every other path at the project root\./);
});

test("the board helper takes the values from agent-board.json and refuses a file that isn't clear", t => {
  const f = project(t);
  f.ok("--onboard", "--apply");
  mkdirSync(join(f.dir, "bin"));
  writeFileSync(join(f.dir, "bin/curl"), `#!/bin/bash\ncat >/dev/null; printf '%s\\n' "\${@: -1}" >> "$HOME/calls"; printf '{"agents":[]}\\n200'\n`, { mode: 0o700 });
  const call = env => spawnSync(join(f.cwd, ".board/board.sh"), ["agents"], { env: { ...f.env, BOARD_URL: undefined, PATH: join(f.dir, "bin") + ":" + f.env.PATH, BOARD_TOKEN: "token", ...env }, encoding: "utf8" });
  const calls = () => existsSync(join(f.dir, "calls")) ? readFileSync(join(f.dir, "calls"), "utf8") : "";
  call();
  assert.equal(calls(), "https://board.test/api/projects/sample/agents\n");
  assert.match(call({ BOARD_URL: "https://other.test" }).stderr, /in the environment and in agent-board\.json differ, so nothing was sent/);
  const text = f.read(json);
  for (const [content, pattern] of [
    [text.replace("{", '{ "PROJECT_ID": "other",'), /has no usable PROJECT_ID/], [text.replace("{", '{ "PROJECT\\u005fID": "other",'), /has no usable PROJECT_ID/],
    [text.replace('"sample"', '"sample\\n"'), /has no usable PROJECT_ID/], [text.replace('"sample"', "7"), /has no usable PROJECT_ID/],
    [text.replace("https://board.test", "http://board.test"), /has no usable BOARD_URL/], [text.replace("zone-a", "{{TRUST_ZONE}}"), /has no usable TRUST_ZONE/],
    [text.replace(/"PROJECT_ID.*\n/, ""), /has no usable PROJECT_ID/], ["{", /is not valid JSON/], ["", /agent-board\.json/],
  ]) {
    f.put(json, content);
    const child = call();
    assert.equal(child.status, 1, content);
    assert.match(child.stderr, pattern);
  }
  assert.equal(calls().split("\n").length, 2);
});
