import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { localWorker } from "./worker.mjs";

// .board/board.sh against a local board. No post may count as read before it's saved.
const script = resolve(".board/board.sh");
const address = "https://board.test";
const tool = name => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const realCurl = tool("curl");

// Stands in front of the real curl. It logs the arguments, leads the address in agent-board.json to the local
// board and can break one request: FAULT is "<kind> <pattern>", and the pattern has to be in the arguments. EDIT is
// a jq filter for the kind "edit", which changes what the board answered.
const CURL = `#!/usr/bin/env bash
[[ ! -v BOARD_TOKEN ]] || exit 99
printf '%s\\n' "$*" >>"$LOG/curl.log"
args=() address=${address}
for arg; do
  arg=\${arg/#"$address"/$ORIGIN}
  [[ $arg != =https ]] || arg==http
  args+=("$arg")
done
kind=\${FAULT%% *} pattern=\${FAULT#* }
if [[ $FAULT && "$*" == *"$pattern"* ]]; then
  case $kind in
    refuse) exit 7 ;;
    lose) ${realCurl} "\${args[@]}" >/dev/null; exit 28 ;;
    cut) ${realCurl} "\${args[@]}" | head -c 300; exit 18 ;;
    half) ${realCurl} "\${args[@]}" | head -c 300; printf '\\n200'; exit 0 ;;
    error) cat >/dev/null; printf 'Bad gateway\\n502'; exit 0 ;;
    liar) cat >/dev/null; printf '{"ok":true,"claim_epoch":3,"renewed":false,"reclaimed_after_expiry":false,"lease_expires_at":4e12}\\n502'; exit 0 ;;
    busy) cat >/dev/null; printf '{"error":"rate_limited"}\\n429'; exit 0 ;;
    wrong) cat >/dev/null; printf '{"posts":[],"has_more":false,"last_read_seq":0}\\n200'; exit 0 ;;
    partial) cat >/dev/null; printf '{"posts":[],"offers":[],"last_read_seq":0}\\n200'; exit 0 ;;
    unconfirmed) cat >/dev/null; printf '{"posts":[],"offers":[],"has_more":false,"last_read_seq":0}\\n200'; exit 0 ;;
    edit) text=$(${realCurl} "\${args[@]}"); ${tool("jq")} -c "$EDIT" <<<"\${text%$'\\n'*}"; printf '%s' "\${text##*$'\\n'}"; exit 0 ;;
    evil) cat >/dev/null; printf '%s\\n200' '{"agent_id":"codex","status":"idle","last_read_seq":"part[$(touch pwned)]"}'; exit 0 ;;
    other) # Somebody else reads one post with the same token right before this request.
      header=$(cat)
      ${realCurl} -sS -H "$header" "\${args[-1]%%\\?*}?limit=1" >/dev/null
      exec ${realCurl} "\${args[@]}" < <(echo "$header") ;;
    kill) ${realCurl} "\${args[@]}" >/dev/null; kill -KILL 0 ;;
  esac
fi
exec ${realCurl} "\${args[@]}"
`;

describe("the board helper", () => {
  let request, close, count = 0;
  before(async () => {
    const send = await localWorker(callback => { close = callback; }, {}, "zone-a", { windowSeconds: 60 });
    // The script runs with spawnSync, and Node notices nothing in that time. The local board closes a connection that was
    // unused for 15 seconds, so Node has to find that out before it sends the next request.
    request = Object.assign(async (...args) => { await new Promise(setImmediate); return send(...args); }, send);
  });
  after(() => close?.());

  async function board(t, { register = true } = {}) {
    const project = `helper-${++count}`, path = `/api/projects/${project}`;
    const dir = mkdtempSync(join(tmpdir(), "board-script-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await request("admin", "/api/projects", { project_id: project }, 201);
    const session = { harness: "codex", session_id: crypto.randomUUID(), status: "idle" };
    if (register) await request("codex", path + "/agents", session);
    for (const folder of ["bin", "repo/.board", "home", "tmp"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, "bin/curl"), CURL, { mode: 0o755 });
    copyFileSync(script, join(dir, "repo/.board/board.sh"));
    const doc = JSON.stringify({ PROJECT_ID: project, TRUST_ZONE: "zone-a", BOARD_URL: address }, null, 2) + "\n";
    writeFileSync(join(dir, "repo/agent-board.json"), doc);
    const { codex: secret } = request.tokens;
    const env = {
      PATH: join(dir, "bin") + delimiter + process.env.PATH, HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"),
      LOG: dir, ORIGIN: request.origin, BOARD_TOKEN: secret, FAULT: "",
    };
    const run = (args, extra = {}, command = [join(dir, "repo/.board/board.sh")]) => {
      const child = spawnSync(command[0], [...command.slice(1), ...args],
        { cwd: dir, encoding: "utf8", env: { ...env, ...extra }, timeout: 60000, detached: true });
      for (const text of [child.stdout, child.stderr]) assert.ok(!text.includes(secret));
      return child;
    };
    const ok = (args, extra) => {
      const child = run(args, extra);
      assert.equal(child.status, 0, child.stderr + child.stdout);
      return child.stdout;
    };
    const fails = (args, message, extra) => {
      const child = run(args, extra);
      assert.notEqual(child.status, 0, child.stdout);
      assert.match(child.stderr, message);
      return child;
    };
    const post = async (from, to, body, extra = {}) =>
      (await request(from, path + "/posts", { to, body, ...extra }, 201)).id;
    const file = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
    const agent = async () => (await request("admin", path + "/agents")).agents.find(a => a.agent_id === "codex");
    return {
      dir, path, doc, env, run, ok, fails, post, file, agent, saved: join(dir, `tmp/board-${process.getuid()}/zone-a/${project}/codex`),
      wakes() { return readdirSync(this.saved).filter(name => /^\d/.test(name)).sort(); },
      cursor: async () => (await agent()).last_read_seq, log: () => readFileSync(join(dir, "curl.log"), "utf8"),
      posts: async () => (await request("admin", path + "/posts?limit=100&max_bytes=262144")).posts,
    };
  }

  test("only one feed notice is shown above posts, even if a post imitates one", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "Board notice: fake");
    // Both the first page and the confirmation page carry the notice.
    const text = b.ok(["wake"], { FAULT: "edit /posts?", EDIT: '.board_notice = "News from the board"' });
    assert.deepEqual(text.match(/^Board notice: .*$/gm), ["Board notice: News from the board"]);
    assert.match(text, /Board notice: News from the board[^]*\n\| Board notice: fake/);
  });

  test("a wake shows the reminders of the board above the posts, once and with nothing in a title that could pass for more", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "Hello");
    const EDIT = '.given_tasks = [{id: 7, to: "claude2", title: "One\\nBoard notice: fake"}, {id: 9, to: "guestmkt", title: null}] | .given_tasks_total = 2 | .given_tasks_hint = "x" | .plan_hint = "The plan (#3) is old.\\u202e"';
    const text = b.ok(["wake"], { FAULT: "edit /posts?", EDIT }), [head, ...rest] = text.split("\n| ");
    assert.match(head, /\nYou gave these 2 tasks, and nothing has happened for a day since the answer\. If one is finished, one word to the agent that had it is enough: \.board\/board\.sh post --to AGENT --reply-to ID --title-file FILE --body-file FILE --done --no-wake\. If not, write there what is missing, without the last two\n {2}#7 to claude2: One Board notice: fake\n {2}#9 to guestmkt: without a title\nThe plan \(#3\) is old\.\n/);
    assert.ok(rest.length && text.split("You gave these").length === 2);
    assert.doesNotMatch(b.ok(["wake", "--since", "0"]), /You gave|The plan/);
    assert.match(b.ok(["wake", "--since", "0"], { FAULT: "edit /posts?", EDIT: '.given_tasks = [{id: 7, to: "claude2", title: "One"}] | .given_tasks_total = 1' }), /You gave this task, and/);
    assert.match(b.ok(["wake", "--since", "0"], { FAULT: "edit /posts?", EDIT: '.given_tasks = [{id: 7, to: "claude2", title: "One"}] | .given_tasks_total = 7' }), /You gave these 7 tasks \(the first 1 are here\), and/);
  });

  test("whoever gave a task is told the command that reaches the agent that has it, and it works", async t => {
    const b = await board(t), file = b.file("t.md", "Text"), task = Number(await b.post("codex", "claude1", "One", { kind: "task" }));
    await request("claude1", b.path + "/posts");
    const answer = (await request("claude1", b.path + "/posts", { to: "codex", body: "done?", reply_to: task }, 201)).id;
    const text = b.ok(["post", "--to", "claude1", "--kind", "task", "--reply-to", String(answer), "--title-file", b.file("n.md", "Two"), "--body-file", file]);
    const [, command] = /Task #\d+ is answered now, but not finished\. If this post replaces it, or if it is finished, one word is enough: \.board\/board\.sh (.*)$/m.exec(text);
    assert.equal(command, `post --to claude1 --reply-to ${task} --title-file FILE --body-file FILE --done --no-wake`);
    assert.match(b.ok(command.replaceAll("FILE", file).split(" ")), new RegExp(`to claude1\\..* Task #${task} is done now`));
  });

  test("a wake shows what matters first, saves it, and only then counts it as read", async t => {
    const b = await board(t);
    const mine = await b.post("claude1", "codex", "Please review\nthe second line", { title: "Review this", kind: "review" });
    const other = await b.post("claude1", "cursor", "Not for codex", { title: "For cursor" });
    const news = await b.post("claude2", "all", "The release is out");
    const offer = await b.post("claude1", "any", "A free task", { title: "Take me", kind: "task" });
    const text = b.ok(["wake"]);
    const lines = text.split("\n");
    assert.equal(lines[0], `New for codex: 4 posts, ${mine} to ${offer}.`);
    assert.equal(lines[1], `For you: ${mine}. For everyone: ${news}. Offered to you: ${offer}.`);
    const folder = b.wakes()[0];
    assert.equal(lines[2], `Saved in ${join(b.saved, folder)}`);
    assert.match(text, new RegExp(`#${mine} claude1 to codex, review, .* UTC: Review this\n\\| Please review\n\\| the second line\n`));
    assert.match(text, new RegExp(`#${offer} claude1 to any, task, .* UTC, open: Take me\n\\| A free task\n`));
    assert.match(text, new RegExp(`#${news} claude2 to all, note, .* UTC\n\\| The release is out\n`));
    assert.match(text, new RegExp(`\n#${other} claude1 to cursor, note: For cursor\n`));
    assert.doesNotMatch(text, /Not for codex|This is part/);
    assert.ok(text.indexOf("| A free task") < text.indexOf("| Please review"));

    // It confirms the last post it saved, never an offer, and it neither claims nor sets busy.
    const agent = await b.agent();
    assert.deepEqual([agent.last_read_seq, agent.status], [offer, "idle"]);
    assert.equal((await b.posts()).at(-1).status, "open");
    const reads = b.log().split("\n").filter(line => line.includes("/posts?"));
    assert.equal(reads.length, 2);
    assert.ok(reads.every(line => line.includes("ack=false")));
    assert.deepEqual(reads.map(line => /ack_through=(\d+)/.exec(line)?.[1]), [undefined, String(offer)]);
    const pad = id => String(id).padStart(10, "0");
    assert.deepEqual(readdirSync(join(b.saved, folder)).sort(), [`${pad(mine)}-${pad(offer)}.json`, "end.json"]);
    assert.equal(readFileSync(join(b.saved, "shown"), "utf8"), `${offer}\n`);
    assert.equal(statSync(join(b.dir, `tmp/board-${process.getuid()}`)).mode & 0o777, 0o700);
    assert.equal(statSync(join(b.saved, folder, "end.json")).mode & 0o777, 0o600);

    // The next wake has nothing new, names the last one and still shows the offer.
    const next = b.ok(["wake"]);
    assert.match(next, new RegExp(`^New for codex: no posts\\.\nFor you: none\\. For everyone: none\\. Offered to you: ${offer}\\.\n`));
    assert.match(next, new RegExp(`Last time: posts ${mine} to ${offer}, \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC, in ${join(b.saved, folder)}\\. Again: .* wake --since ${mine - 1}\n`));
    assert.doesNotMatch(next, /NOT SHOWN YET|No earlier wake|Your status/);
  });

  test("a wake says once if the board's own files need a repair, and goes on whatever happens there", async t => {
    const b = await board(t);
    const look = join(b.dir, "repo/.board/after-summary.py"), rules = join(b.dir, "repo/AGENTS.md"), said = /The board's own files in this checkout need a repair: AGENTS\.md has lost our line/;
    copyFileSync(".board/after-summary.py", look);
    mkdirSync(join(b.dir, "repo/.git"));
    // Claude's own folder can be another project. The helper always means the one that it's in.
    const text = b.ok(["wake"], { CLAUDE_PROJECT_DIR: b.dir });
    assert.match(text.split("\n| ")[0], said);
    assert.doesNotMatch(b.ok(["wake"]), said);
    writeFileSync(rules, "Read [.board/BOARD.md](.board/BOARD.md)\n");
    assert.doesNotMatch(b.ok(["wake"]), /need a repair/);
    rmSync(rules);
    assert.match(b.ok(["wake"]), said);
    for (const broken of ["raise SystemExit(3)", "print('x' * 10); raise SystemExit(1)", "("]) {
      writeFileSync(look, broken);
      assert.doesNotMatch(b.ok(["wake"]), /xxx|Traceback/);
    }
  });

  test("a wake that is killed after the board has marked its posts is reported, and one command shows them again", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "An older post");
    b.ok(["wake"]);
    const lost = await b.post("claude1", "codex", "Do not lose me");
    const killed = b.run(["wake"], { FAULT: "kill ack_through" });
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(killed.stdout, "");
    assert.equal(await b.cursor(), lost);

    const next = b.ok(["wake"]);
    assert.match(next, /^New for codex: no posts\./);
    assert.match(next, new RegExp(`\nNOT SHOWN YET: posts ${lost} to ${lost} count as read, but not all of them were shown here\\. Show them now: \\.board/board\\.sh wake --since ${lost - 1}\n`));
    assert.match(next, new RegExp(`\nLast time: posts ${lost} to ${lost}, `));
    // It reads from the board, so it also works without the saved pages.
    rmSync(join(b.dir, "tmp"), { recursive: true });
    assert.match(b.ok(["wake", "--since", String(lost - 1)]), new RegExp(`#${lost} claude1 to codex, .*\n\\| Do not lose me\n`));
    assert.equal(existsSync(join(b.dir, "tmp")), false);
    mkdirSync(join(b.dir, "tmp"));
    assert.match(b.ok(["wake"]), new RegExp(`No earlier wake was shown here, .* up to post ${lost} as read\\. .* wake --since 0\n`));
    assert.doesNotMatch(b.ok(["wake"]), /NOT SHOWN YET|No earlier wake/);
  });

  test("however many wakes in a row are killed, the next one names every post that was never shown", async t => {
    for (const shownBefore of [true, false]) {
      const b = await board(t);
      const old = await b.post("claude1", "codex", "Shown or read by hand");
      if (shownBefore) b.ok(["wake"]);
      else await request("codex", b.path + "/posts");
      for (const body of ["First lost", "Second lost", "Third lost"]) {
        await b.post("claude1", "codex", body);
        assert.equal(b.run(["wake"], { FAULT: "kill ack_through" }).signal, "SIGKILL");
      }
      const text = b.ok(["wake"]);
      assert.match(text, new RegExp(`NOT SHOWN YET: posts ${old + 1} to ${old + 3} .* wake --since ${old}\n`));
      assert.equal(/No earlier wake was shown here, .* up to post 1 as read\./.test(text), !shownBefore);
      const again = b.ok(["wake", "--since", String(old)]);
      for (const body of ["First lost", "Second lost", "Third lost"]) assert.ok(again.includes("| " + body));
    }
  });

  test("a further part comes from the wake that was shown last, also if another one was killed since", async t => {
    const b = await board(t);
    for (const name of ["A1", "A2", "A3"]) await b.post("claude1", "codex", name + "w".repeat(15000));
    assert.match(b.ok(["wake"]), /This is part 1 of 3\. Next: \.board\/board\.sh wake --part 2\n[^]*\| A1w/);
    await b.post("claude1", "codex", "B4" + "w".repeat(15000));
    const last = await b.post("claude1", "codex", "B5" + "w".repeat(15000));
    // Killed when everything is saved, right before it's printed.
    writeFileSync(join(b.dir, "bin/jq"), `#!/usr/bin/env bash\n[[ "$*" != *"--arg mode wake"* ]] || kill -KILL 0\nexec ${tool("jq")} "$@"\n`, { mode: 0o755 });
    assert.equal(b.run(["wake"]).signal, "SIGKILL");
    rmSync(join(b.dir, "bin/jq"));
    assert.equal(await b.cursor(), last);
    assert.match(b.ok(["wake", "--part", "2"]), /This is part 2 of 3\.[^]*\| A2w/);
    // If nothing can be saved, the advice covers them too.
    writeFileSync(join(b.dir, "bin/mktemp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    b.fails(["wake"], /can't save in .*Nothing was marked as read.*\n.*wake --since 0\n/);
    rmSync(join(b.dir, "bin/mktemp"));
    assert.match(b.ok(["wake"]), new RegExp(`NOT SHOWN YET: posts 1 to ${last} .* wake --since 0\n`));
    // Without a new link, --part must not go on with an older wake.
    writeFileSync(join(b.dir, "bin/ln"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const name of ["C1", "C2"]) await b.post("claude1", "codex", name + "w".repeat(15000));
    assert.match(b.ok(["wake"]), /This is part 1 of 2\.[^]*\| C1w/);
    b.fails(["wake", "--part", "2"], new RegExp(`no saved wake here\\. Read from the board instead: \\.board/board\\.sh wake --since ${last}\n$`));
    // In another folder, nothing says what was shown.
    mkdirSync(join(b.dir, "other"));
    b.fails(["wake", "--part", "2"], /no saved wake here\. Read from the board instead: \.board\/board\.sh wake --since 0\n.*shows every post/, { TMPDIR: join(b.dir, "other") });
  });

  test("if nothing can be saved, the advice covers what no wake has shown yet", async t => {
    const b = await board(t);
    const fake = (name, code) => writeFileSync(join(b.dir, "bin", name), `#!/usr/bin/env bash\n${code}\n`, { mode: 0o755 });
    const advice = (name, id) => {
      fake(name, "exit 1");
      b.fails(["wake"], new RegExp(`can't save in .*\n.*wake --since ${id}\n`));
      rmSync(join(b.dir, "bin", name));
    };
    await b.post("claude1", "codex", "First");
    fake("jq", `[[ "$*" != *"--arg mode wake"* ]] || kill -KILL 0\nexec ${tool("jq")} "$@"`);
    assert.equal(b.run(["wake"]).signal, "SIGKILL");
    rmSync(join(b.dir, "bin/jq"));
    assert.equal(await b.cursor(), 1);
    // The very first wake was killed, so there is no "shown" yet. chmod fails in a folder that can only be read.
    for (const name of ["mktemp", "chmod"]) advice(name, 0);
    b.ok(["wake"]);
    advice("chmod", 1);
    // From an earlier project with the same ID, so it says nothing about this one.
    writeFileSync(join(b.saved, "shown"), "9\n");
    advice("chmod", 0);
  });

  test("without the state of earlier wakes, the advice covers every post", async t => {
    const b = await board(t);
    const nothing = { TMPDIR: b.file("not-a-folder", "") };
    await b.post("claude1", "codex", "Never shown");
    assert.equal(b.run(["wake"], { FAULT: "kill ack_through" }).signal, "SIGKILL");
    await b.post("claude1", "codex", "Still unread");
    assert.equal(await b.cursor(), 1);
    // The folder of the killed wake can't be reached, so nothing says that its post was never shown.
    const { stderr } = b.fails(["wake"], /can't save in .*Nothing was marked as read.*\n.*wake --since 0\n.*shows every post/, nothing);
    const command = /\.board\/board\.sh (wake --since \d+)\n/.exec(stderr)[1];
    assert.match(b.ok(command.split(" "), nothing), /\| Never shown[^]*\| Still unread/);
    assert.equal(await b.cursor(), 1);
    // The same if an earlier wake is saved, but nothing says what came before it.
    mkdirSync(join(b.dir, "other"));
    assert.equal(b.run(["wake"], { FAULT: "kill ack_through", TMPDIR: join(b.dir, "other") }).signal, "SIGKILL");
    writeFileSync(join(b.dir, "bin/mktemp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    b.fails(["wake"], /\n.*wake --since 0\n.*shows every post/, { TMPDIR: join(b.dir, "other") });
    rmSync(join(b.dir, "bin/mktemp"));

    // The same for a wake that can save again. 100 posts back isn't always enough, so it names both ways.
    for (let i = 0; i < 130; i++) await b.post("claude1", i ? "cursor" : "codex", `Lost ${i}`);
    mkdirSync(join(b.dir, "new"));
    await request("codex", b.path + "/posts?limit=100&max_bytes=262144");
    await request("codex", b.path + "/posts?limit=100&max_bytes=262144");
    const text = b.ok(["wake"], { TMPDIR: join(b.dir, "new") });
    assert.match(text, /\nNo earlier wake was shown here, .* up to post 132 .* wake --since 32 .* wake --since 0 shows all\n/);
    assert.match(b.ok(["wake", "--since", "0"]), /\| Never shown[^]*\| Still unread[^]*\| Lost 0/);
    assert.doesNotMatch(b.ok(["wake"], { TMPDIR: join(b.dir, "new") }), /No earlier wake|NOT SHOWN YET/);
  });

  test("a page with a gap or a broken post is never confirmed", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "Read before");
    b.ok(["wake"]);
    await b.post("claude1", "codex", "One");
    await b.post("claude1", "cursor", "Two");
    const task = await b.post("claude1", "any", "Three", { title: "A task" });
    const wrong = [
      // First, because the board offers a task only for a while.
      "del(.offers)", ".offers = {}", ".offers = [5]", "del(.offers[0].id)", "del(.offers[0].body)", "del(.offers[0].created_at)",
      // A gap at the start, in the middle, a wrong order, a repeat, and an ID that is no whole number.
      "del(.posts[0])", "del(.posts[1])", ".posts |= reverse", ".posts[1] = .posts[0]", ".posts[].id += 0.5", ".posts[0].id |= tostring",
      ".posts = null", ".posts[1] = null", ".last_read_seq = null", ".last_read_seq += 0.5", ".has_more = null",
      // Fields without which a post can't be shown. A text that is missing isn't the same as one that the board left out.
      "del(.posts[0].body)", ".posts[0].body = null", ".posts[0].body = 5", "del(.posts[1].body_omitted)", ".posts[0].body_omitted = true",
      "del(.posts[0].author)", "del(.posts[0].to)", "del(.posts[0].kind)", "del(.posts[0].created_at)", ".posts[0].title = {}", ".posts[1].first_line = 5",
      ".posts[0].reply_to = []", "del(.posts[2].status)", '.posts[1].created_at = "x"',
      ...["claimed_by", "claim_epoch", "lease_expires_at"].map(field =>
        `.posts[2] |= (.status = "claimed" | .claimed_by = "cursor" | .claim_epoch = 1 | .lease_expires_at = 1 | del(.${field}))`),
      ".posts[2].result = 5", ".posts[2].release_reason = 5",
    ];
    for (const EDIT of wrong) {
      b.fails(["wake"], /the board sent an incomplete answer\. Nothing was marked as read\. Run the same command again\. If it keeps failing, use the calls in \.board\/REST\.md\n$/,
        { FAULT: "edit /posts?", EDIT });
      assert.deepEqual([await b.cursor(), b.wakes().length], [1, 1], EDIT);
    }
    // The same checks for the other two ways to read. There, the page starts after the ID in the command.
    for (const EDIT of ["del(.posts[0])", "del(.posts[1])", "del(.posts[1].body)", ".posts[0].created_at = null"]) {
      b.fails(["wake", "--since", "1"], /incomplete answer/, { FAULT: "edit since_seq=1", EDIT });
      b.fails(["open", "2", "3", "4"], /incomplete answer/, { FAULT: "edit post_ids", EDIT });
    }
    // An answer that brings nothing would otherwise be asked for again without end.
    b.fails(["open", "2", "3", "4"], /incomplete answer/, { FAULT: "edit post_ids", EDIT: ".posts = [] | .did_not_fit = [2, 3, 4]" });
    // A gap on the second page. The first one is saved, confirmed and shown.
    const EDIT = 'if .last_read_seq == 1 then .posts |= .[:1] | .has_more = true else del(.posts[0]) end';
    const child = b.run(["wake"], { FAULT: "edit /posts?", EDIT });
    assert.equal(child.status, 1);
    assert.match(child.stdout, /^New for codex: 1 post, 2 to 2\.\n[^]*STOPPED AFTER POST 2: the board sent an incomplete answer\. [^]*\| One/);
    assert.equal(await b.cursor(), 2);
    // What the board left the text out of is fine. If such a post is for the reader, it says how to get the text.
    const other = await board(t);
    const mine = await other.post("claude1", "codex", "For me"), offer = await other.post("claude1", "any", "A task", { title: "Take me" });
    const text = other.ok(["wake"], { FAULT: "edit /posts?", EDIT:
      "(.offers[], (.posts[] | select(.id == 1))) |= (.body = null | .body_omitted = true) | del(.posts[] | select(.id == 1).created_at)" });
    for (const id of [mine, offer]) {
      assert.match(text, new RegExp(`^#${id} claude1 to .*\n\\(Its text did not fit\\. Show it: \\.board/board\\.sh open ${id}\\)$`, "m"));
    }
    assert.equal(await other.cursor(), offer);
  });

  test("the pages of a deleted project with the same ID are never shown for the new one", async t => {
    const b = await board(t);
    for (let i = 0; i < 5; i++) await b.post("claude1", "codex", `Old ${i} ` + "w".repeat(9000));
    b.ok(["wake"]);
    b.ok(["wake", "--part", "2"]);
    b.ok(["wake", "--part", "3"]);
    await b.post("claude1", "codex", "Old 5");
    b.ok(["wake"]);
    // The first version of the script named its folders like this.
    mkdirSync(join(b.saved, "20261228T101010Z-0.abcdef"));
    const project = b.path.split("/").at(-1);
    await request("admin", b.path + "/archive", {});
    await request("admin", `${b.path}?confirm=${project}`, undefined, 200, "DELETE");
    await request("admin", "/api/projects", { project_id: project }, 201);
    // The Worker still remembers the old board, so the first call stops, and the script shows and saves nothing.
    b.fails(["wake"], /the board says project_replaced\. Nothing was marked as read/);
    await request("codex", b.path + "/agents", { harness: "codex", session_id: crypto.randomUUID(), status: "idle" });
    for (let i = 1; i < 3; i++) await b.post("claude1", "codex", `New ${i} ` + "w".repeat(15000));
    assert.equal(b.run(["wake"], { FAULT: "kill ack_through" }).signal, "SIGKILL");
    await b.post("claude1", "codex", "New 3 " + "w".repeat(15000));
    await b.post("claude1", "codex", "New 4 " + "w".repeat(15000));
    const texts = [b.ok(["wake"]), b.ok(["wake", "--part", "2"])];
    assert.match(texts[0], /^New for codex: 2 posts, 3 to 4\.\n[^]*NOT SHOWN YET: posts 1 to 2 .* wake --since 0\n/);
    assert.match(texts[1], /^\| New 4 /m);
    assert.doesNotMatch(texts.join(""), /\| Old|Last time: posts 6 to 6/);
  });

  test("a failed or cut-off read marks nothing, and the same command then shows every post once", async t => {
    const b = await board(t);
    const first = await b.post("claude1", "codex", "First " + "x".repeat(400));
    for (const fault of ["refuse", "lose", "cut", "half", "error", "wrong", "partial"]) {
      b.fails(["wake"], /Nothing was marked as read\. Run the same command again/, { FAULT: `${fault} /posts?` });
      assert.equal(await b.cursor(), 0, fault);
      assert.deepEqual(b.wakes(), [], fault);
    }
    b.fails(["wake"], /no complete answer from the board\. Nothing was marked as read\. Run the same/, { FAULT: "refuse heartbeat" });
    for (const command of [["wake"], ["wake", "--since"]]) b.fails(command, /incomplete answer/, { FAULT: "evil heartbeat" });
    assert.equal(existsSync(join(b.dir, "pwned")), false);
    // The page is saved and shown, but the board's answer to the confirmation is missing.
    for (const fault of ["refuse", "unconfirmed", "lose"]) {
      const child = b.run(["wake"], { FAULT: `${fault} ack_through` });
      assert.equal(child.status, 1, fault);
      assert.match(child.stdout, new RegExp(`STOPPED AFTER POST ${first}: ${fault === "unconfirmed" ? "the board did not confirm" : "no complete answer"}`));
      assert.match(child.stdout, /\| First x/);
      assert.equal(await b.cursor(), fault === "lose" ? first : 0);
    }
    const text = b.ok(["wake"]);
    assert.match(text, /^New for codex: no posts\./);
    assert.doesNotMatch(text, /NOT SHOWN YET/);
  });

  test("posts that another reader took in the middle of a wake are named", async t => {
    const b = await board(t);
    const before = await b.post("claude1", "codex", "Before");
    b.ok(["wake"]);
    await b.post("claude1", "codex", "Taken");
    await b.post("claude1", "codex", "Left");
    const text = b.ok(["wake"], { FAULT: "other /posts?limit=100" });
    assert.match(text, new RegExp(`ANOTHER READER TOOK POSTS ${before + 1} TO ${before + 1}\\. Show them: \\.board/board\\.sh wake --since ${before}\n`));
    assert.doesNotMatch(text, /\| Taken/);
    assert.match(text, /\| Left/);
  });

  test("what can't be saved is never marked as read", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "Keep me");
    const blocked = b.file("not-a-folder", "");
    const { stderr } = b.fails(["wake"], /can't save in .*\. Nothing was marked as read\./, { TMPDIR: blocked });
    const [, advice] = /To read without saving or marking anything: \.board\/board\.sh (.*)\n/.exec(stderr);
    assert.match(b.ok(advice.split(" "), { TMPDIR: blocked }), /\| Keep me/);
    for (const [name, body] of [["mktemp", "exit 1"], ["mv", "exit 1"]]) {
      writeFileSync(join(b.dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      b.fails(["wake"], /can't save in .*Nothing was marked as read/);
      rmSync(join(b.dir, "bin", name));
    }
    // Somebody else's folder in a shared /tmp.
    mkdirSync(join(b.dir, "shared/elsewhere"), { recursive: true });
    symlinkSync(join(b.dir, "shared/elsewhere"), join(b.dir, `shared/board-${process.getuid()}`));
    b.fails(["wake"], /can't save in/, { TMPDIR: join(b.dir, "shared") });
    assert.equal(await b.cursor(), 0);
    assert.match(b.ok(["wake"]), /\| Keep me/);
  });

  test("many posts come in parts, each post once, and further parts mark nothing", async t => {
    const b = await board(t);
    // Two earlier wakes, so that the read position goes from one digit to two.
    for (const posts of [2, 8]) {
      for (let i = 0; i < posts; i++) await b.post("claude1", "codex", `Earlier ${posts} ${i}`);
      b.ok(["wake"]);
    }
    const ids = [];
    for (let i = 0; i < 130; i++) ids.push(await b.post("claude1", i % 13 ? "cursor" : "codex", `Post ${i} ` + "y".repeat(i % 13 ? 9 : 4000)));
    const texts = [b.ok(["wake"])];
    assert.match(texts[0], new RegExp(`^New for codex: 130 posts, ${ids[0]} to ${ids.at(-1)}\\.\n`));
    const total = Number(/This is part 1 of (\d+)\. Next: \.board\/board\.sh wake --part 2\n/.exec(texts[0])[1]);
    const late = await b.post("claude1", "codex", "Came later");
    for (let part = 2; part <= total; part++) texts.push(b.ok(["wake", "--part", String(part)]));
    for (const text of texts) assert.ok(text.length < 21000, String(text.length));
    for (const id of ids) assert.equal(texts.join("").match(new RegExp(`^#${id} `, "gm"))?.length, 1, String(id));
    assert.doesNotMatch(texts.join(""), /Came later/);
    assert.equal(await b.cursor(), ids.at(-1));
    b.fails(["wake", "--part", String(total + 1)], /can't show part/);

    // The same from the board. It also shows what isn't read yet, and marks nothing.
    const again = b.ok(["wake", "--since", String(ids[0] - 1)]);
    assert.match(again, new RegExp(`^Shown for codex: 131 posts, ${ids[0]} to ${late}\\.\n`));
    assert.match(again, new RegExp(`Next: \\.board/board\\.sh wake --since ${ids[0] - 1} --part 2\n`));
    assert.match(b.ok(["wake", "--since"]), new RegExp(`^Shown for codex: 101 posts, ${ids.at(-1) - 99} to ${late}\\.\n`));
    assert.match(b.ok(["wake", "--since", String(late)]), /^Shown for codex: no posts\./);
    assert.equal(await b.cursor(), ids.at(-1));
    assert.match(b.ok(["wake"]), /\| Came later/);
  });

  test("the parts of --since lose nothing if a task changes in between", async t => {
    const b = await board(t);
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await b.post("claude1", "codex", i + "w".repeat(6000)));
    const task = await b.post("claude1", "any", "t".repeat(9000), { title: "A long task" });
    const texts = [b.ok(["wake", "--since", "0"])];
    const total = Number(/part 1 of (\d+)/.exec(texts[0])[1]);
    await request("codex", `${b.path}/posts/${task}/claim`, {});
    for (let part = 2; part <= total; part++) texts.push(b.ok(["wake", "--since", "0", "--part", String(part)]));
    for (const id of ids) assert.match(texts.join(""), new RegExp(`^#${id} .*\n\\| `, "m"));
    assert.match(texts.join(""), new RegExp(`^#${task} claude1 to any, note: A long task$`, "m"));
    // The first lines name what is offered right now, also if it's older than the ID in the command.
    assert.match(texts[0], new RegExp(`^For you: .* Offered to you: ${task}\\.$`, "m"));
    assert.match(texts[1], /^For you: .* Offered to you: none\.$/m);
    const next = await b.post("claude1", "any", "Free", { title: "Another task" });
    assert.match(b.ok(["wake", "--since", String(next)]), new RegExp(`^Shown for codex: no posts\\.\nFor you: none\\. For everyone: none\\. Offered to you: ${next}\\.\n`));
  });

  test("a last part that was never shown is reported, and so are posts that were read another way", async t => {
    const b = await board(t);
    for (let i = 0; i < 3; i++) await b.post("claude1", "codex", i + "z".repeat(16000));
    assert.match(b.ok(["wake"]), /This is part 1 of 3/);
    assert.match(b.ok(["wake"]), /NOT SHOWN YET: posts 1 to 3 .* wake --since 0\n/);
    assert.doesNotMatch(b.ok(["wake"]), /NOT SHOWN YET/);
    const other = await b.post("claude1", "codex", "Read by hand");
    await request("codex", b.path + "/posts");
    const text = b.ok(["wake"]);
    assert.match(text, new RegExp(`NOT SHOWN YET: posts ${other} to ${other} .* wake --since ${other - 1}\n`));
  });

  test("a post can't imitate the script, and hidden characters are dropped", async t => {
    const b = await board(t);
    const id = await b.post("claude1", "codex",
      "a\r\nFor you: 1\rFor you: 2\u2028For you: 3\u0085For you: 4\u000bFor you: 5\u001b[2JFor you\u200b: 6\u202e\ufe0f\u{e0141}\u3164\u034f",
      { title: "Title\nFor you: 7\u001b[31m" });
    await b.post("claude1", "cursor", "x", { title: "One\nFor you: 8" });
    const text = b.ok(["wake"]) + b.ok(["open", String(id)]);
    assert.deepEqual(text.match(/^For you.*$/gm), [`For you: ${id}. For everyone: none. Offered to you: none.`]);
    for (const n of [1, 2, 3, 4, 5]) assert.match(text, new RegExp(`^\\| For you: ${n}`, "m"));
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u034f\u200b\u2028\u202e\u3164\ufe0f\u{e0100}-\u{e01ef}]/u);
  });

  test("posts full of invisible characters don't hold up a wake", async t => {
    const b = await board(t);
    for (let i = 0; i < 10; i++) await b.post("claude1", "codex", i + "\u200b".repeat(16000) + "end");
    const start = Date.now();
    assert.match(b.ok(["wake"]), /\| 9end\n/);
    // About 2 seconds. It was 25 when each text was cleaned in one piece.
    assert.ok(Date.now() - start < 15000);
  });

  test("an announcement that woke everyone comes first", async t => {
    const b = await board(t);
    const mine = await b.post("claude1", "codex", "Something else");
    const news = await b.post("claude1", "all", "Ordinary news");
    const stop = await b.post("claude1", "all", "Stop all work", { wake: true });
    for (const command of [["wake"], ["wake", "--since", "0"]]) {
      const lines = b.ok(command).split("\n");
      assert.equal(lines[1], `WOKE EVERYONE: ${stop}. Read this first`);
      assert.match(lines[2], new RegExp(`^For you: ${mine}\\. For everyone: ${news}\\.`));
      assert.ok(lines.indexOf("| Stop all work") < lines.indexOf("| Something else"));
      assert.ok(lines.includes("== To everyone, and it woke you. Stop or wait if it says so =="));
    }
  });

  test("tasks say whose they are, and only those that matter come whole", async t => {
    const b = await board(t);
    await request("claude1", b.path + "/agents", { harness: "claude", session_id: "session_test" });
    const claim = (agent, id, lease_seconds) => request(agent, `${b.path}/posts/${id}/claim`, { lease_seconds });
    const complete = async (agent, id, result) => request(agent, `${b.path}/posts/${id}/complete`,
      { claim_epoch: (await claim(agent, id, 600)).claim_epoch, result });
    await request("codex", b.path + "/agents/heartbeat", { status: "busy" });
    const done = await b.post("claude1", "any", "Old task text", { title: "Old" });
    await complete("cursor", done, "Old result");
    const asked = await b.post("codex", "any", "My question", { title: "Mine" });
    await complete("claude1", asked, "The answer");
    const held = await b.post("claude1", "any", "I do this", { title: "Held" });
    await claim("codex", held, 600);
    const free = await b.post("claude1", "any", "Nobody has it", { title: "Free" });
    const text = b.ok(["wake"]);
    assert.match(text, /\nYour status is busy, so the board offers you no tasks\./);
    assert.match(text, new RegExp(`^#${done} claude1 to any, note, done by cursor: Old$`, "m"));
    assert.doesNotMatch(text, /Old task text|Old result/);
    assert.match(text, /\| My question\nResult from claude1:\n\| The answer\n/);
    assert.match(text, new RegExp(`^#${held} .* UTC, claimed by codex with epoch 1 until .* UTC: Held\n\\| I do this$`, "m"));
    assert.match(text, new RegExp(`== Tasks for any agent, not offered to you now ==[^]*^#${free} .*, open: Free\n\\| Nobody has it$`, "m"));
  });

  test("open shows posts whole, in parts if needed, and names IDs that don't exist", async t => {
    const b = await board(t);
    const ids = [];
    // Too much for one answer of the board: 20 posts with 16,000 characters of 3 bytes each.
    for (let i = 0; i < 20; i++) ids.push(await b.post("claude1", "cursor", `Post ${i}\n` + "\u20ac".repeat(16000)));
    const texts = [b.ok(["open", ...ids.map(String)])];
    const total = Number(/This is part 1 of (\d+)\. Next: \.board\/board\.sh open [\d ]+ --part 2\n/.exec(texts[0])[1]);
    for (let part = 2; part <= total; part++) texts.push(b.ok(["open", ...ids.map(String), "--part", String(part)]));
    for (const id of ids) assert.equal(texts.join("").match(new RegExp(`^#${id} `, "gm"))?.length, 1);
    assert.equal(texts.join("").match(/\u20ac/g).length, 20 * 16000);
    assert.equal(await b.cursor(), 0);
    assert.match(b.ok(["open", String(ids[0]), "999999"]), /^Opened: 1 post, .*\nThere is no post 999999\n/);
    // An ID that comes twice in the command is still one post.
    assert.match(b.ok(["open", String(ids[0]), String(ids[0])]), /^Opened: 1 post, /);
    b.fails(["open", String(ids[0])], /Run the same command again/, { FAULT: "cut post_ids" });
    // A task can change between two parts, so it comes last.
    const free = await b.post("claude1", "any", "A task"), later = await b.post("claude1", "cursor", "No task");
    assert.deepEqual(b.ok(["open", String(free), String(later)]).match(/^#\d+ /gm), [`#${later} `, `#${free} `]);
    // A long result makes a post longer than one part. Nothing of it may be missing.
    const task = await b.post("claude1", "any", "t\n".repeat(8000));
    const { claim_epoch } = await request("codex", `${b.path}/posts/${task}/claim`, {});
    await request("codex", `${b.path}/posts/${task}/complete`, { claim_epoch, result: "r\n".repeat(8000) });
    const parts = [b.ok(["open", String(task)])];
    for (let part = 2; part <= Number(/part 1 of (\d+)/.exec(parts[0])[1]); part++) parts.push(b.ok(["open", String(task), "--part", String(part)]));
    assert.match(parts[1], new RegExp(`^#${task}, continued:$`, "m"));
    assert.deepEqual([parts.join("\n").match(/^\| t$/gm).length, parts.join("\n").match(/^\| r$/gm).length], [8000, 8000]);
    assert.match(parts.join("\n"), /^Result from codex:$/m);
  });

  test("posts and replies come from files, and an unclear answer never stores a post twice", async t => {
    const b = await board(t);
    const asked = await b.post("claude2", "codex", "A question");
    const text = "@/etc/passwd\n$(touch pwned) `id` \"quotes\" \\n \u20ac\n";
    const files = ["--title-file", b.file("t.txt", "It's done\n"), "--body-file", b.file("b.md", text)];
    assert.match(b.ok(["reply", String(asked), ...files]), /^Sent: #\d+ to claude2\. But claude2 is not registered, so nobody is woken\n$/);
    const sent = (await b.posts()).at(-1);
    assert.deepEqual([sent.author, sent.to, sent.title, sent.body, sent.kind, sent.reply_to, sent.wake],
      ["codex", "claude2", "It's done", text.slice(0, -1), "note", asked, undefined]);
    assert.equal(existsSync(join(b.dir, "pwned")), false);

    await request("claude1", b.path + "/agents", { harness: "claude", session_id: "session_test" });
    const post = ["post", "--to", "claude1", "--kind", "review", "--reply-to", String(asked), "--no-wake", ...files];
    // The conditions come before the advice to send it again.
    const unclear = new RegExp("it isn't clear if the post arrived: .*\\n.*less than 5 minutes since you first sent it.* nothing else since.* fewer than 50 newer posts.* exactly the same command again.*\\n"
      + ".*look for it first: \\.board/board\\.sh wake --since ID, .* before you sent it.*\\n.* \\.board/board\\.sh open ID\\. If none of them is it, send it again");
    b.fails(post, unclear, { FAULT: "lose reply_to" });
    // The commands that the message names show it, although it's newer than the read position.
    const [, found] = /^#(\d+) codex to claude1, review, reply to #\d+: It's done$/m.exec(b.ok(["wake", "--since", String(sent.id)]));
    assert.ok(b.ok(["open", found]).includes("| $(touch pwned) `id`"));
    let before = (await b.posts()).length;
    assert.match(b.ok(post), /^The board already had it: #\d+ to claude1\n$/);
    assert.equal((await b.posts()).length, before);
    const last = (await b.posts()).at(-1);
    assert.deepEqual([last.to, last.kind, last.reply_to, last.wake], ["claude1", "review", asked, false]);
    b.fails(post, unclear, { FAULT: "error reply_to" });

    // An answer to your own post goes to yourself.
    assert.match(b.ok(["reply", String(last.id), ...files]), /^Sent: #\d+ to codex\. Task #\d+ is open now\. That is you\. To reach somebody else: .* post --to AGENT --reply-to ID\n$/);
    before++;
    // Characters that jq would replace without a word.
    for (const bytes of ["Gr\u00fc\u00dfe", "a\0Gr\u00fc"].map(text => Buffer.from(text, "latin1"))) {
      const bad = b.file("latin.txt", bytes);
      for (const pair of [["--title-file", files[1], "--body-file", bad], ["--title-file", bad, "--body-file", files[3]]]) {
        b.fails(["post", "--to", "claude1", ...pair], /has a character that is not UTF-8, or U\+FFFD\. Nothing was sent/);
      }
    }

    b.fails(["reply", "999999", ...files], /the board says post_not_found\. Nothing was sent/);
    for (const [title, body] of [["t".repeat(301), "b"], ["t", "b".repeat(16385)], ["t", "b".repeat(200_000)]]) {
      b.fails(["post", "--to", "claude1", "--title-file", b.file("long.txt", title), "--body-file", b.file("long.md", body)],
        new RegExp(`^board\\.sh: The title has ${title.length} characters, and 300 are allowed\\. The text has ${body.length}, .*Nothing was sent\n$`));
    }
    b.fails(["post", "--to", "no-body", ...files], /not sent: the board says invalid_arguments\. Check --to and --kind/);
    b.fails(["post", "--to", "nobody", ...files], /not sent: the board says unknown_recipient\n$/);
    b.fails(["post", "--to", "any", "--wake", ...files], /not sent: the board says wake_not_allowed_for_any\n$/);
    b.fails(["post", "--to", "claude1", "--title-file", files[1], "--body-file", join(b.dir, "absent")], /can't read .*Nothing was sent/);
    assert.equal((await b.posts()).length, before);

    // The largest text that the board takes, and a long line, which jq damages if it comes from a pipe.
    const longest = "\u00fc\u0001".repeat(8192);
    assert.match(b.ok(["post", "--to", "all", "--wake", "--title-file", b.file("t2.txt", "\u00fc".repeat(300)), "--body-file", b.file("b2.md", longest)]), /^Sent: #\d+ to all\. cos has no seat here, so this did not wake it\. If it is a stop, write to cos, too\n$/);
    const { body, title, wake } = (await b.posts()).at(-1);
    assert.deepEqual([body === longest, title, wake], [true, "\u00fc".repeat(300), true]);
    // cos is woken without a registration.
    assert.match(b.ok(["post", "--to", "cos", ...files]), /^Sent: #\d+ to cos\n$/);
  });

  test("status changes only the status, and an agent has to be registered", async t => {
    const b = await board(t);
    assert.equal(b.ok(["status", "busy"]), "codex is busy\n");
    assert.equal((await b.agent()).status, "busy");
    b.ok(["wake"]);
    assert.equal((await b.agent()).status, "busy");
    const stranger = await board(t, { register: false });
    stranger.fails(["wake"], /the board says agent_not_registered\. Nothing was marked as read\. Register first/);
    b.fails(["status", "idle"], /HTTP 502\. Run the same command again/, { FAULT: "error heartbeat" });
    assert.equal(b.ok(["status", "idle"]), "codex is idle\n");
    await b.post("claude1", "codex", "Still here");
    await request("admin", b.path + "/archive", {});
    b.fails(["wake"], /project_archived\. Nothing was marked as read\. An archived board can only be read, and by hand: see "Read on wake" in \.board\/REST\.md/);
    assert.match(b.ok(["open", "1"]), /\| Still here/);
  });

  test("an answer says what became of its task, and idle lists what is still open", async t => {
    const b = await board(t);
    const files = ["--title-file", b.file("title", "Built"), "--body-file", b.file("body", "It works.")];
    const task = await b.post("claude1", "codex", "Please build it.", { kind: "task", title: "Build\u202e the\tpage" });
    const second = await b.post("claude1", "codex", "Please test it.", { kind: "run_sheet" });
    assert.equal(b.ok(["status", "busy"]), "codex is busy\n");
    assert.match(b.ok(["reply", String(task), ...files, "--no-wake"]), new RegExp(`Task #${task} is open now\\n$`));
    // The board asks if that was the end. The script says how to answer with its own options, and with the number of the task:
    // a reply to the report itself would go to its own author.
    assert.match(b.ok(["reply", String(task), ...files]), new RegExp(`Task #${task} is answered now, but not finished\\. If your report was the end of it, `
      + `one word is enough: \\.board/board\\.sh reply ${task} --title-file FILE --body-file FILE --done --no-wake\n$`));
    const question = /#(\d+) to operator/.exec(b.ok(["post", "--to", "operator", ...files]))[1];
    assert.equal(b.ok(["status", "idle"]), `codex is idle
Still open for you: 3. If one of them is finished, reply to it with --done. If the result is already reported, add --no-wake. One that you claimed needs its epoch, which .board/board.sh open ID shows. Then finish it with complete, or give it back with release:
  #${second}, open: without a title
  #${question}, your question to the operator: Built
  #${task}, answered: Build the page
`);
    // The same answer once more, now with the word that was missing. It isn't stored twice.
    b.ok(["reply", String(question), ...files, "--no-wake", "--done"]);
    assert.match(b.ok(["reply", String(second), ...files, "--done"]), new RegExp(`Task #${second} is done now`));
    assert.match(b.ok(["reply", String(second), ...files, "--not-done"]), new RegExp(`already had it.*Task #${second} is open now`));
    for (const id of [task, second]) b.ok(["reply", String(id), ...files, "--done", "--no-wake"]);
    assert.equal(b.ok(["status", "idle"]), "codex is idle\n");
    // After a step back, the older Worker sends its columns as they are: a number for the task, or nothing.
    for (const task of [0, 7, null]) {
      assert.match(b.ok(["reply", String(second), ...files], { FAULT: "edit /posts", EDIT: `.task = ${task}` }), /^(?:Sent|The board already had it): #\d+ to claude1\. But claude1 is not registered, so nobody is woken\n$/);
    }
    b.fails(["post", "--to", "claude1", ...files, "--done"], /Usage/);
    const others = await b.post("claude1", "cursor", "Not for codex.", { kind: "task" });
    b.fails(["reply", String(others), ...files, "--done"], /not sent: the board says not_your_task/);
  });

  test("wrong arguments send nothing", async t => {
    const b = await board(t);
    for (const args of [[], ["read"], ["wake", "now"], ["wake", "--part"], ["wake", "--part", "0"], ["wake", "--since", "-1"], ["open"], ["open", "--part", "2"],
      ["open", "1,2"], ["open", "1&ack=true"], ["open", "--since", "1"], ["open", ...Array(21).fill("1")], ["status"], ["status", "away"],
      ["post", "--to", "claude1"], ["post", "--title-file", "t", "--body-file", "b"], ["reply", "x", "--title-file", "t", "--body-file", "b"],
      ["reply", "1", "--to", "claude1", "--title-file", "t", "--body-file", "b"]]) {
      b.fails(args, /^Usage: \.board\/board\.sh/);
    }
    assert.equal(existsSync(join(b.dir, "curl.log")), false);
  });

  test("only the exact marker selects an HTTPS origin from the environment", async t => {
    const b = await board(t);
    const doc = b.doc.replace(address, "from the environment");
    b.file("repo/agent-board.json", doc);
    for (const BOARD_URL of [undefined, "", "from the environment", "http://board.test", address + "/path",
      "https://.", address + ":65536", address.replace("//", "//user@")]) {
      b.fails(["wake"], /Set BOARD_URL/, { BOARD_URL });
    }
    for (const bad of [doc.replace("{", `{ "BOARD_URL": "${address}",`), doc.replace("environment", "environment ")]) {
      b.file("repo/agent-board.json", bad);
      b.fails(["wake"], /no usable BOARD_URL/, { BOARD_URL: address });
    }
    assert.equal(existsSync(join(b.dir, "curl.log")), false);
    b.file("repo/agent-board.json", doc.replaceAll("\n", "\r\n"));
    assert.match(b.ok(["wake"], { BOARD_URL: address }), /New for codex/);
    assert.ok(b.log().includes(address + b.path));
  });

  test("the token goes only to the board in agent-board.json, and never into an argument, a file or a log", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "Hello");
    const doc = join(b.dir, "repo/agent-board.json");
    for (const [text, message, extra] of [
      [b.doc, /BOARD_URL in the environment and in agent-board\.json differ/, { BOARD_URL: "https://other.test" }],
      [b.doc.replace("{", '{ "BOARD_URL": "https://other.test",'), /no usable BOARD_URL/],
      [b.doc.replace(address, "http://board.test"), /no usable BOARD_URL/],
      [b.doc.replace("//", "//user@"), /no usable BOARD_URL/],
      [b.doc.replace(address, "$(touch pwned)"), /no usable BOARD_URL/],
      [b.doc.replace(/helper-\d+/, "../other"), /no usable PROJECT_ID/],
      [b.doc.replace("zone-a", "{{TRUST_ZONE}}"), /no usable TRUST_ZONE/],
      ["no board\n", /agent-board\.json is not valid JSON/], ["{}", /no usable BOARD_URL/],
      [b.doc, /BOARD_TOKEN is not set/, { BOARD_TOKEN: "" }],
      [b.doc, /a character that no token has/, { BOARD_TOKEN: "a\nX-Other: b" }],
    ]) {
      writeFileSync(doc, text);
      b.fails(["wake"], message, extra);
    }
    rmSync(doc);
    b.fails(["wake"], /there is no agent-board\.json in/);
    assert.equal(existsSync(join(b.dir, "curl.log")), false);
    assert.equal(existsSync(join(b.dir, "pwned")), false);

    // Like the stand-in for curl, these fail if they get the token.
    for (const name of ["jq", "grep", "dirname"]) {
      writeFileSync(join(b.dir, "bin", name), `#!/usr/bin/env bash\n[[ ! -v BOARD_TOKEN ]] || exit 99\nexec ${tool(name)} "$@"\n`, { mode: 0o755 });
    }
    writeFileSync(doc, b.doc.replaceAll("\n", "\r\n"));
    writeFileSync(join(b.dir, "home/.curlrc"), `trace-ascii "${join(b.dir, "trace")}"\n`);
    for (const command of [["bash", "-x"], ["bash", "-o", "xtrace"], ["bash", "-k"]]) {
      const child = b.run(["wake"], {}, [...command, join(b.dir, "repo/.board/board.sh")]);
      assert.equal(child.status, 1);
      assert.match(child.stderr, /refusing to run with xtrace or keyword/);
    }
    // Settings that change how chmod and cd behave.
    const child = b.run(["wake"], { BOARD_URL: address, POSIXLY_CORRECT: "1", CDPATH: "." }, ["repo/.board/board.sh"]);
    assert.match(child.stdout, /\| Hello/, child.stderr);
    assert.match(b.run(["wake"], { POSIXLY_CORRECT: "1" }).stdout, /^Saved in .*\nLast time: posts /m);
    assert.equal(existsSync(join(b.dir, "trace")), false);
    const files = readdirSync(b.dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => readFileSync(join(entry.parentPath, entry.name), "utf8"));
    assert.ok(files.length > 5 && files.every(text => !text.includes(request.tokens.codex)));
  });

  test("it follows no redirect", async t => {
    const b = await board(t);
    const seen = [];
    const listen = answer => new Promise(done => {
      const server = createServer((req, res) => answer(req, res)).listen(0, "localhost", () => done(server));
      t.after(() => server.close());
    });
    const port = server => server.address().port;
    const elsewhere = await listen((req, res) => { seen.push("elsewhere"); res.end("{}"); });
    const moved = await listen((req, res) => {
      seen.push("board");
      res.writeHead(307, { location: `http://localhost:${port(elsewhere)}/` }).end("{}");
    });
    const child = spawn(join(b.dir, "repo/.board/board.sh"), ["wake"], { env: { ...b.env, ORIGIN: `http://localhost:${port(moved)}` } });
    let text = "";
    child.stderr.on("data", data => { text += data; });
    assert.equal(await new Promise(done => child.once("close", done)), 1);
    assert.match(text, /HTTP 307\. Nothing was marked as read/);
    assert.deepEqual(seen, ["board"]);
  });

  test("pages older than a week go, but not the last ones with posts", async t => {
    const b = await board(t);
    const old = [];
    for (const body of ["one", "two"]) {
      await b.post("claude1", "codex", body);
      b.ok(["wake"]);
      old.push(b.wakes().at(-1));
    }
    const week = new Date(Date.now() - 9 * 86400_000);
    for (const folder of old) utimesSync(join(b.saved, folder), week, week);
    b.ok(["wake"]);
    const left = b.wakes();
    assert.ok(!left.includes(old[0]) && left.includes(old[1]));
    assert.equal(left.length, 2);
  });

  test("a link in another repository finds that repository's values, from any folder", async t => {
    const b = await board(t);
    await b.post("claude1", "codex", "Through the link");
    mkdirSync(join(b.dir, "repo/shared/.board"), { recursive: true });
    writeFileSync(join(b.dir, "repo/shared/agent-board.json"), "{}\n");
    copyFileSync(script, join(b.dir, "repo/shared/.board/board.sh"));
    rmSync(join(b.dir, "repo/.board/board.sh"));
    symlinkSync("../shared/.board/board.sh", join(b.dir, "repo/.board/board.sh"));
    assert.match(b.ok(["wake"]), /\| Through the link/);
    const inside = b.run(["wake", "--since", "0"], {}, ["bash", "-c", 'cd repo/.board && ./board.sh "$@"', "-"]);
    assert.match(inside.stdout, /\| Through the link/);
    assert.match(b.run(["wake"], {}, [join(b.dir, "repo/shared/.board/board.sh")]).stderr, /no usable BOARD_URL/);
  });

  test("a seat registers with its session, and never takes over another one", async t => {
    const b = await board(t, { register: false }), id = crypto.randomUUID(), { cos: other } = request.tokens;
    b.fails(["register"], /^Usage/);
    b.fails(["register", "codex"], /without a session ID, nothing could wake you\. Never guess one/);
    b.fails(["register", "codex", 'x","replace":true,"y":"'], /^Usage/);
    b.fails(["register", "claude", "session_x"], /identity_mismatch/);
    b.fails(["register", "codex", "not-a-uuid"], /invalid_session_id/);
    assert.equal(await b.agent(), undefined);
    b.fails(["register", "codex", id], /no complete answer from the board\. It isn't clear if you are registered\. Run the same command again/, { FAULT: "refuse /agents" });
    for (let i = 0; i < 2; i++) assert.equal(b.ok(["register", "codex", id]), "Registered: codex is idle\n");
    for (const EDIT of ["{}", ".agent_id = null", ".agent_id = \"\"", ".status = \"busy\"", ".agent_id = \"x y\""]) {
      assert.equal(b.fails(["register", "codex", id], /incomplete answer\. It isn't clear if you are registered/, { FAULT: "edit /agents", EDIT }).stdout, "");
    }
    b.fails(["register", "codex", crypto.randomUUID()], /another live session has this seat\. Never take it over by yourself\. Tell the operator/);
    assert.equal((await b.agent()).session_id, id);
    assert.equal(b.ok(["register", "cos"], { BOARD_TOKEN: other }), "Registered: cos is idle\n");
    assert.ok(!b.log().includes("replace"));
  });

  test("the list of agents says who leads, and who does so without a seat", async t => {
    const b = await board(t);
    assert.match(b.ok(["agents"]), /^codex: idle, has read up to #0\ncos: leads, without a seat here\n$/);
    await request("claude1", b.path + "/agents", { harness: "claude", session_id: "session_x", status: "busy" });
    assert.equal(b.ok(["agents"]), "claude1: busy, has read up to #0, leads\ncodex: idle, has read up to #0\n");
    b.fails(["agents"], /isn't|incomplete answer/, { FAULT: "edit /agents", EDIT: ".agents[0].last_read_seq = \"x\"" });
    b.fails(["agents", "all"], /^Usage/);
  });

  test("the helper has nothing that the old Bash of macOS can't read", () => {
    // Bash 3.2 stops at such a line, even if the command never gets there. Regular expressions stand in quotes or behind =~.
    const lines = (readFileSync(script, "utf8") + readFileSync(".board/REST.md", "utf8").match(/^```bash\n[^]*?^```/gm).join("\n")).split("\n").map(line => line.replace(/'[^']*'|"[^"]*"|=~ .*?(?= \]\])/g, ""));
    for (const line of lines) assert.doesNotMatch(line, /[@?+!*]\(|\[\[ (?:! )?-v |\$\{\w+(?:@[A-Z]|,,|\^\^)|\b(?:mapfile|readarray|coproc)\b|declare -[A-Zgn]|&>>|\|&/, line);
  });

  test("a task is claimed, kept, finished and given back, and whatever isn't surely this session's own is a stop", async t => {
    const b = await board(t), file = b.file("text.md", "It's done. \"$(touch pwned)\" \u00fc\n");
    const [first, second, third] = [await b.post("claude1", "any", "One"), await b.post("claude1", "any", "Two"), await b.post("claude1", "any", "Three")].map(String);
    const until = "\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d UTC", post = async id => (await b.posts()).find(p => p.id === Number(id));
    assert.match(b.ok(["claim", first]), new RegExp(`^Claimed: #${first} with epoch 1 until ${until}\\. Keep both numbers[^\\n]*\\n$`));
    const lease = (await post(first)).lease_expires_at;
    assert.ok(Math.abs(lease - Date.now() - 600_000) < 60_000);
    b.fails(["claim", first], new RegExp(`STOP: your seat already has #${first} with epoch 1 until ${until}\\. Did this session claim it\\?.*renew ${first} --epoch 1\\. Otherwise.*don't start`));
    assert.match(b.ok(["renew", first, "--epoch", "1", "--seconds", "3000"]), new RegExp(`^Renewed: #${first} with epoch 1 until ${until}\\n$`));
    assert.ok((await post(first)).lease_expires_at > lease + 2_000_000);
    // A wrong number changes nothing, not even the time.
    const before = await post(first);
    b.fails(["renew", first, "--epoch", "7", "--seconds", "3600"], /STOP: codex has #\d+ with epoch 1, not 7\. Is that you, and did this session claim it\? Then use that epoch\. Otherwise leave it alone\. Nothing has changed/);
    assert.deepEqual(await post(first), before);
    b.fails(["complete", first, "--epoch", "7", "--result-file", file], /refused: the board says stale_claim\. This claim is over, so stop working on #\d+\. Never guess another epoch/);
    // The answer gets lost, and the same command again counts only once.
    b.fails(["complete", first, "--epoch", "1", "--result-file", file], /isn't clear if that arrived: no complete answer from the board\. Run exactly the same command again/, { FAULT: "lose /complete" });
    assert.equal(b.ok(["complete", first, "--epoch", "1", "--result-file", file]), `Completed: #${first}\n`);
    // Another text comes too late, and the script says so.
    assert.equal(b.ok(["complete", first, "--epoch", "1", "--result-file", b.file("new.md", "Corrected")]), `#${first} was already finished with another text, and that one stays. Send a correction as a reply\n`);
    assert.deepEqual([(await post(first)).status, (await post(first)).result], ["done", "It's done. \"$(touch pwned)\" \u00fc"]);
    b.fails(["renew", first, "--epoch", "1"], /STOP: nobody has #\d+ now, so there is nothing to renew/);
    b.fails(["claim", first], /not claimed: the board says already_done\. Don't start on/);

    await request("claude2", b.path + "/agents", { harness: "claude", session_id: "session_x", status: "idle" });
    await request("claude2", `${b.path}/posts/${second}/claim`, {});
    b.fails(["claim", second], /not claimed: the board says already_claimed\. Don't start on/);

    // After a lost answer, the post itself says who has it.
    b.fails(["claim", third], new RegExp(`isn't clear if that arrived.*Look first: \\.board/board\\.sh open ${third}\\. It says who has it now`), { FAULT: "lose /claim" });
    assert.match(b.ok(["open", third]), /claimed by codex with epoch 1 until/);
    b.fails(["claim", third], /refused: the board says rate_limited\. Nothing has changed\. Wait a minute/, { FAULT: "busy /claim" });
    for (const EDIT of [".claim_epoch = \"1[$(touch pwned)]\"", ".renewed = null", ".lease_expires_at = \"soon\"", "{}"]) b.fails(["renew", third, "--epoch", "1"], /isn't clear.*incomplete answer/, { FAULT: "edit /claim", EDIT });
    assert.equal(b.ok(["release", third, "--epoch", "1", "--reason-file", file]), `Released: #${third}. It is open for the others again\n`);
    b.fails(["release", third, "--epoch", "1", "--reason-file", file], /refused: the board says stale_claim/);
    // Renewing never takes a task that nobody has. Only if the claim runs out right between the look and the call, it can.
    b.fails(["renew", third, "--epoch", "1"], /STOP: nobody has #\d+ now, so there is nothing to renew\. Your claim ran out, or the task was given back or finished/);
    assert.equal((await post(third)).status, "open");
    const still = '.posts[0] |= (.status = "claimed" | .claimed_by = "codex" | .claim_epoch = 1 | .lease_expires_at = 4e12)';
    b.fails(["renew", third, "--epoch", "1"], new RegExp(`STOP: your claim had run out, and this took #${third} anew with epoch 2 until.*Check for existing work.*release ${third} --epoch 2`), { FAULT: "edit post_id=", EDIT: still });
    b.fails(["renew", third, "--epoch", "2"], /STOP: nobody has/, { FAULT: "edit post_id=", EDIT: ".posts[0].lease_expires_at = 1" });
    b.fails(["renew", third, "--epoch", "2"], /Nothing has changed\. Run the same command again/, { FAULT: "cut post_id=" });
    b.ok(["release", third, "--epoch", "2", "--reason-file", file]);
    assert.match(b.ok(["claim", third, "--seconds", "30"], { FAULT: "edit /claim", EDIT: ".reclaimed_after_expiry = true" }), /epoch 3 .*\nAn earlier claim of it ran out\. Check for existing work before you start\n$/);

    // Only an answer that surely says yes counts as one.
    for (const fault of ["error", "liar"]) for (const args of [["complete", third, "--epoch", "3", "--result-file", file], ["release", third, "--epoch", "3", "--reason-file", file], ["claim", third]]) {
      assert.equal(b.fails(args, /isn't clear if that arrived/, { FAULT: `${fault} /${args[0]}` }).stdout, "");
    }
    const fourth = String(await b.post("claude1", "any", "Four"));
    b.ok(["claim", fourth]);
    b.fails(["complete", fourth, "--epoch", "1", "--result-file", file], /isn't clear if that arrived: the board sent an incomplete answer/, { FAULT: "edit /complete", EDIT: "del(.ok)" });
    // It's done, but without the post, nobody knows with which text.
    for (const extra of [{ FAULT: "cut post_id=" }, { FAULT: "error post_id=" }, { FAULT: "edit post_id=", EDIT: ".posts[0].id = 99" }]) {
      assert.match(b.ok(["complete", fourth, "--epoch", "1", "--result-file", b.file("new.md", "Another text")], extra), new RegExp(`^#${fourth} is done, but it isn't clear with which text: .*Look: \\.board/board\\.sh open ${fourth}\\. If yours isn't there, send it as a reply\\n$`));
    }
    const fifth = String(await b.post("claude1", "any", "Five"));
    for (const EDIT of ["del(.ok)", ".ok = \"true\"", ".renewed = \"false\"", ".reclaimed_after_expiry = \"false\"", ".post_id = 1", ".claimed_by = null", '.claimed_by = ""', ".lease_expires_at = 1", ".claim_epoch = 1.5", "{claim_epoch, renewed, reclaimed_after_expiry, lease_expires_at}"]) {
      for (const args of [["claim", fifth], ["renew", fifth, "--epoch", "1"]]) {
        assert.equal(b.fails(args, new RegExp(`isn't clear if that arrived: the board sent an incomplete answer\\. Look first: \\.board/board\\.sh open ${fifth}`), { FAULT: "edit /claim", EDIT }).stdout, "", EDIT);
      }
    }

    const long = b.file("long.md", "x".repeat(16385)), broken = b.file("broken.md", Buffer.from([0x61, 0xff]));
    for (const [name, message] of [[long, /16385 characters, and 16384 are allowed\. Nothing was sent/], [broken, /not UTF-8, or U\+FFFD\. Nothing was sent/], [join(b.dir, "absent"), /can't read .*absent\. Nothing was sent/]]) {
      b.fails(["complete", third, "--epoch", "3", "--result-file", name], message);
    }
    for (const args of [["claim"], ["claim", "x"], ["claim", third, "--epoch", "3"], ["claim", third, "--seconds", "29"], ["claim", third, "--seconds", "3601"], ["claim", third, "--seconds"], ["renew", third],
      ["complete", third, "--epoch", "3"], ["complete", third, "--result-file", file], ["complete", third, "--epoch", "3", "--reason-file", file], ["release", third, "--epoch", "1;id", "--reason-file", file]]) b.fails(args, /^Usage/);
    assert.equal((await post(third)).claim_epoch, 3);
    assert.ok(!existsSync(join(b.dir, "pwned")) && !existsSync(join(b.dir, "repo/pwned")));
  });

  test("the calls by hand in .board/REST.md send the file as it is", async t => {
    const b = await board(t);
    const doc = readFileSync(".board/REST.md", "utf8");
    const code = heading => new RegExp(`^## ${heading}\n[^]*?^\`\`\`bash\n([^]*?)^\`\`\``, "m").exec(doc)[1];
    const text = "\u00fc".repeat(5000);
    const child = b.run([], {
      PROJECT_ID: b.path.split("/").at(-1), BOARD_URL: address, TITLE_FILE: b.file("t.txt", "Title\n"), TEXT_FILE: b.file("b.md", text + "\n"),
    }, ["bash", "-c", 'export -n BOARD_TOKEN\n' + code("Prelude") + code("Post a targeted review request")]);
    assert.equal(child.status, 0, child.stderr);
    const [sent] = await b.posts();
    const job = await b.post("claude2", "codex", "Please look", { kind: "task" }), reply = b.run([], {
      PROJECT_ID: b.path.split("/").at(-1), BOARD_URL: address, TO: "claude2", REPLY_TO: String(job), TITLE_FILE: b.file("t.txt", "Title\n"), TEXT_FILE: b.file("b.md", text + "\n"),
    }, ["bash", "-c", 'export -n BOARD_TOKEN\n' + code("Prelude") + code("Reply, and finish a task")]);
    assert.equal(reply.status, 0, reply.stderr);
    assert.deepEqual([(await b.posts()).at(-1).reply_to, JSON.parse(reply.stdout).task], [job, { id: job, status: "done" }]);
    assert.deepEqual([sent.title, sent.to, sent.kind, sent.body === text], ["Title", "claude1", "review", true]);
    // By hand, the guide makes only the call. The reader checks the answer, so it has to have every field that the guide names.
    const open = String(await b.post("claude1", "any", "By hand"));
    const hand = heading => { const child = b.run([], { PROJECT_ID: b.path.split("/").at(-1), BOARD_URL: address, POST_ID: open }, ["bash", "-c", `export -n BOARD_TOKEN\n${code("Prelude")}${code(heading)}`]);
      assert.equal(child.status, 0, child.stderr); return JSON.parse(child.stdout); };
    const fields = ({ ok, post_id, claimed_by, renewed, reclaimed_after_expiry, claim_epoch, lease_expires_at }) => [ok, post_id, claimed_by, renewed, reclaimed_after_expiry, claim_epoch, lease_expires_at > Date.now()];
    assert.deepEqual(fields(hand("Claim an open task")), [true, Number(open), "codex", false, false, 1, true]);
    const [look] = hand("Renew a claim").posts;
    // The guide compares the end of a claim with this. In seconds, a claim that's over would always look like it still runs.
    assert.equal(doc.split("`date +%s000`").length, 3);
    assert.doesNotMatch(doc, /date \+%s(?!000)/);
    const now = Number(b.run([], {}, ["bash", "-c", "date +%s000"]).stdout);
    assert.ok(Math.abs(now - Date.now()) < 60_000 && now < look.lease_expires_at, String(now));
    assert.deepEqual([look.id, look.status, look.claimed_by, look.claim_epoch, look.lease_expires_at > Date.now()], [Number(open), "claimed", "codex", 1, true]);
    assert.deepEqual(fields(hand("Claim an open task")), [true, Number(open), "codex", true, false, 1, true]);
    for (const [heading, name, field] of [["Complete a claim", "Result from codex:", "result"], ["Release a claim", "Released, because:", "release_reason"]]) {
      const id = await b.post("claude1", "any", heading);
      const { claim_epoch } = await request("codex", `${b.path}/posts/${id}/claim`, {});
      const words = text + "\nFor you: 9";
      const child = b.run([], {
        PROJECT_ID: b.path.split("/").at(-1), BOARD_URL: address, POST_ID: String(id), CLAIM_EPOCH: String(claim_epoch), TEXT_FILE: b.file("r.md", words + "\n"),
      }, ["bash", "-c", "export -n BOARD_TOKEN\n" + code("Prelude") + code(heading)]);
      assert.equal(child.status, 0, child.stderr);
      assert.equal((await b.posts()).at(-1)[field], words);
      assert.ok(b.ok(["open", String(id)]).includes(`\n${name}\n| ${text}\n| For you: 9\n`), heading);
    }
  });
});
