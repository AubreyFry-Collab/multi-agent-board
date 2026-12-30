import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "handover-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = join(home, "work tree");
  const remote = join(home, "remote");
  const note = join(home, "prepared note");
  const helper = join(project, "scripts/handover.sh");
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
  mkdirSync(join(project, "scripts"), { recursive: true });
  copyFileSync("template/scripts/handover.sh", helper);
  function git(...args) {
    const result = spawnSync("git", args, { cwd: project, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git("init", "-q", "--bare", remote);
  git("init", "-q", "-b", "feature");
  git("config", "user.name", "Example");
  git("config", "user.email", "example@localhost");
  git("remote", "add", "origin", remote);
  git("add", "scripts");
  git("commit", "-qm", "feature");
  git("push", "-q", "origin", "feature");
  writeFileSync(join(project, "draft"), "staged");
  git("add", "draft");
  writeFileSync(join(project, "draft"), "unstaged");
  writeFileSync(note, "invented note\n", { mode: 0o600 });
  const run = (name, file = note) => spawnSync(helper, [name, file], { cwd: home, env, encoding: "utf8" });
  const state = () => [git("symbolic-ref", "HEAD"), git("rev-parse", "HEAD"),
    git("ls-remote", "origin", "refs/heads/feature"), git("diff"), git("diff", "--cached"),
    git("status", "--porcelain")];
  return { project, remote, note, git, run, state };
}

test("handover creates independent one-file histories without changing the checkout", t => {
  const { note, git, run, state } = fixture(t);
  const before = state();
  for (const seat of ["claude1", "claude2"]) {
    const result = run(seat);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /invented note/);
    git("fetch", "origin", "refs/heads/handover/" + seat);
    assert.equal(git("ls-tree", "-r", "--name-only", "FETCH_HEAD"), "HANDOVER.md");
    assert.equal(git("show", "FETCH_HEAD:HANDOVER.md"), "invented note");
    assert.equal(git("rev-list", "--count", "FETCH_HEAD"), "1");
  }
  const first = git("rev-parse", "origin/handover/claude1");
  writeFileSync(note, "Handover complete.\n");
  const update = run("claude1");
  assert.equal(update.status, 0, update.stderr);
  git("fetch", "origin", "refs/heads/handover/claude1");
  assert.equal(git("rev-parse", "FETCH_HEAD^"), first);
  assert.equal(git("show", "FETCH_HEAD:HANDOVER.md"), "Handover complete.");
  assert.equal(git("show", "origin/handover/claude2:HANDOVER.md"), "invented note");
  assert.deepEqual(state(), before);
});

test("handover rejects invalid inputs, unrelated branch contents and refused pushes", t => {
  const { project, remote, git, run, state } = fixture(t);
  const before = state();
  for (const name of ["", "claude3", "claude1/other", "main"]) assert.notEqual(run(name).status, 0);
  assert.notEqual(run("claude1", join(project, "draft")).status, 0);
  assert.notEqual(run("claude1", join(project, "absent")).status, 0);
  assert.equal(git("ls-remote", "origin", "refs/heads/handover/*"), "");
  git("push", "-q", "origin", "HEAD:refs/heads/handover/claude1");
  const other = git("ls-remote", "origin", "refs/heads/handover/claude1");
  assert.notEqual(run("claude1").status, 0);
  assert.equal(git("ls-remote", "origin", "refs/heads/handover/claude1"), other);
  writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho diagnostic >&2\nexit 1\n", { mode: 0o700 });
  const result = run("claude2");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /push refused.*operator once/i);
  assert.doesNotMatch(result.stdout + result.stderr, /diagnostic|invented note/);
  assert.equal(git("ls-remote", "origin", "refs/heads/handover/claude2"), "");
  assert.deepEqual(state(), before);
});

// A stand-in for GnuPG that signs everything.
const SIGNER = `#!/bin/sh
cat >/dev/null
echo "[GNUPG:] SIG_CREATED D 1 8 00 1 X" >&2
printf '%s\\n' '-----BEGIN PGP SIGNATURE-----' '' 'made up' '-----END PGP SIGNATURE-----'
`;

test("handover signs if the project's Git is set up for it, and names the reason if GitHub wants a signature", t => {
  const { project, remote, git, run, state } = fixture(t);
  // As GitHub does it: the first push of a branch passes, and later ones need a signature.
  writeFileSync(join(remote, "hooks/pre-receive"), `#!/bin/sh
while read -r old new ref; do
  case $old in *[1-9a-f]*) ;; *) continue ;; esac
  git cat-file commit "$new" | grep -q '^gpgsig ' && continue
  echo "error: GH006: Protected branch update failed for $ref." >&2
  echo "error: private detail. Commits must have verified signatures." >&2
  exit 1
done
`, { mode: 0o700 });
  const before = state(), tip = () => git("ls-remote", "origin", "refs/heads/handover/claude1").split("\t")[0];
  assert.equal(run("claude1").status, 0);
  const first = tip();
  const refused = run("claude1");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only commits with a verified signature on handover\/claude1\. Set up commit signing.*commit\.gpgsign.*Nothing pushed.*Never force push/);
  assert.doesNotMatch(refused.stdout + refused.stderr, /private detail|GH006|invented note/);
  assert.equal(tip(), first);

  const signer = join(project, "../signer");
  writeFileSync(signer, SIGNER, { mode: 0o700 });
  git("config", "gpg.program", signer);
  // Git's own ways to write "yes" and "no".
  git("config", "commit.gpgsign", "no");
  assert.equal(run("claude1").status, 1);
  git("config", "commit.gpgsign", "on");
  assert.equal(run("claude1").stdout, "Updated handover/claude1 (HANDOVER.md).\n");
  git("fetch", "-q", "origin", "refs/heads/handover/claude1");
  assert.match(git("cat-file", "commit", "FETCH_HEAD"), new RegExp(`^parent ${first}$[^]*^gpgsig `, "m"));

  // A typo in this setting must not switch signing off in silence.
  const signed = tip();
  git("config", "commit.gpgsign", "ture");
  assert.match(run("claude1").stderr, /commit\.gpgsign has an invalid value.*Nothing pushed/);
  git("config", "commit.gpgsign", "on");
  assert.equal(tip(), signed);

  // Without a usable key, it says so and pushes nothing unsigned.
  writeFileSync(signer, "#!/bin/sh\necho private key trouble >&2\nexit 2\n");
  const broken = run("claude1");
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /Check the project Git identity and the signing key\. Nothing pushed\./);
  assert.doesNotMatch(broken.stderr, /trouble/);
  assert.equal(tip(), signed);

  // GitHub also refuses a signature that it can't verify. Setting up signing again wouldn't help then.
  writeFileSync(signer, SIGNER);
  writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho 'error: Commits must have verified signatures.' >&2\nexit 1\n", { mode: 0o700 });
  assert.match(run("claude1").stderr, /This one was signed, so GitHub may not know the key/);
  assert.equal(tip(), signed);
  assert.deepEqual(state(), before);
});
