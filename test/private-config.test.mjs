import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadPrivateConfig } from "../scripts/private-config.mjs";

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "private-config-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(script, args, env = {}) {
  const child = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8", timeout: 10_000 });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

test("a checkout without private/ uses generic zones and no accounts, and one with it uses its config", t => {
  const dir = tempDir(t);
  const script = join(dir, "scripts/private-config.mjs");
  for (const folder of ["scripts", "src"]) mkdirSync(join(dir, folder));
  for (const file of ["scripts/private-config.mjs", "src/rules.mjs"]) copyFileSync(resolve(file), join(dir, file));
  const template = join(dir, "private/template");
  for (const zone of ["zone-a", "zone-b", "zone-c", "zone-d"]) {
    assert.deepEqual(cli(script, [zone, "example"]), { status: 0, stdout: "\n".repeat(12) + template + "\n", stderr: "" });
  }
  assert.deepEqual(cli(script, ["zone-x"]), { status: 1, stdout: "", stderr: "Unknown trust zone\n" });
  assert.equal(cli(script, ["constructor"]).status, 1);

  mkdirSync(join(dir, "private"));
  writeFileSync(join(dir, "private/config.json"), JSON.stringify({
    zones: { "zone-x": { github_token_env: "ZONE_TOKEN" } },
    accounts: [{ owners: ["Example"], name: "N", email: "e@example.invalid", github_token_env: "ACCOUNT_TOKEN", collaborator: "helper" }],
    default_identity: { name: "D", email: "d@example.invalid" },
    seat_defaults: { claude2: { effort: "low" }, cursor: { model: "m", params: [{ id: "a", value: "1" }, { id: "b", value: "x=y" }] } },
  }));
  symlinkSync(join(dir, "scripts"), join(dir, "linked"));
  for (const path of [script, join(dir, "linked/private-config.mjs")]) {
    assert.equal(cli(path, ["zone-x", "EXAMPLE"]).stdout, ["ZONE_TOKEN", "N", "e@example.invalid", "ACCOUNT_TOKEN", "helper",
      "D", "d@example.invalid", "ZONE_TOKEN ACCOUNT_TOKEN",
      "", "--effort low", "", "--model m --param a=1 --param b=x=y", template, ""].join("\n"));
    assert.equal(cli(path, ["zone-a"]).status, 1);
  }
});

test("invalid private configs are refused", t => {
  const file = join(tempDir(t), "config.json");
  const load = () => loadPrivateConfig({ BOARD_PRIVATE_CONFIG: file });
  assert.throws(load, /private_config_invalid/); // An explicit file must exist.
  const account = { owners: ["example"], name: "N", email: "e@example.invalid" };
  const invalid = [
    "not json", "null", "[]", { zones: [] }, { zones: { "../bad": {} } }, { zones: { "zone-a": null } },
    { zones: { "zone-a": { github_token_env: "lower" } } }, { accounts: {} }, { accounts: [{ ...account, owners: "example" }] },
    { accounts: [{ ...account, owners: ["a/b"] }] }, { accounts: [{ ...account, name: "two\nlines" }] },
    { accounts: [{ ...account, email: "" }] }, { accounts: [{ ...account, collaborator: "not a login" }] },
    { accounts: [{ ...account, github_token_env: "A B" }] }, { default_identity: { name: "N" } }, { config_dir: "relative" },
    { seat_host: "ssh host" }, { seat_host: [] }, { seat_host: ["-x"] }, { seat_host: ["ssh", 1] }, { seat_host: ["ssh", "a\nb"] },
    ...[
      [], { cos: {} }, { constructor: {} }, { claude1: null }, { claude1: { mode: "plan" } }, { claude1: { params: [] } },
      { codex: { permission_mode: "auto" } }, { codex: { model: "two words" } }, { codex: { model: "--config" } }, { codex: { effort: 1 } },
      { cursor: { effort: "high" } }, { cursor: { params: {} } }, { cursor: { params: [{ id: "a" }] } },
      { cursor: { params: [{ id: "a=b", value: "c" }] } }, { cursor: { params: [{ id: "a", value: true }] } },
    ].map(seat_defaults => ({ seat_defaults })),
  ];
  for (const value of invalid) {
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    assert.throws(load, /^Error: private_config_invalid$/, JSON.stringify(value));
    assert.deepEqual(cli(resolve("scripts/private-config.mjs"), ["zone-a"], { BOARD_PRIVATE_CONFIG: file }),
      { status: 1, stdout: "", stderr: "Invalid private config file\n" });
  }
  writeFileSync(file, JSON.stringify({ accounts: [account] }));
  assert.deepEqual(load().accounts, [account]);
});

test("the published example config is valid and shows every supported setting", () => {
  const env = { BOARD_PRIVATE_CONFIG: resolve("private.example/config.json") };
  assert.equal(loadPrivateConfig(env).config_dir, "/home/example/.config/agent-board");
  assert.deepEqual(loadPrivateConfig(env).seat_host, ["ssh", "example-seat-host"]);
  const { status, stdout } = cli(resolve("scripts/private-config.mjs"), ["zone-b", "example-org"], env);
  assert.equal(status, 0);
  // One line for each setting the launchers read. None is empty.
  assert.deepEqual(stdout.split("\n"), [
    "EXAMPLE_ZONE_GITHUB_TOKEN", "Example User", "user@example.com", "EXAMPLE_ACCOUNT_GITHUB_TOKEN", "example-helper",
    "Example Default", "default@example.com", "EXAMPLE_ZONE_GITHUB_TOKEN EXAMPLE_ACCOUNT_GITHUB_TOKEN",
    "--model example-model --effort high --permission-mode auto --environment env_example1", "--model example-model --effort medium --permission-mode acceptEdits --environment env_example2",
    "--model example-model --effort high", "--model example-model --param example-setting=high",
    resolve("private.example/template"), "",
  ]);
});
