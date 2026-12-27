import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

for (const [cli, setting] of [["claude", "CLAUDE_SMOKE_USER"], ["codex", "CODEX_SCRATCH_USER"]]) {
  test(cli + " updater requires the service user before starting", () => {
    const name = cli + "-cli-update";
    const dir = "deploy/" + name + "/";
    const unit = readFileSync(dir + "agent-board-" + name + ".service", "utf8");
    assert.match(unit, /^EnvironmentFile=\/etc\/agent-board\/updaters\.env$/m);
    for (const env of [{}, { [setting]: "" }]) {
      const result = spawnSync("/bin/bash", [dir + name + ".sh", "--check"], { env, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.ok(result.stderr.includes(setting));
    }
  });
}
