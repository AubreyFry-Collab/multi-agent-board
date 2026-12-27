import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PROJECT_ID, validProject, validZone } from "../src/rules.mjs";

test("the shell launchers use the same project ID rule as the Worker", () => {
  for (const file of ["swarm-start.sh", "swarm-delete.sh"]) {
    const copies = readFileSync("scripts/" + file, "utf8").match(/\^\[a-z0-9\]\S*?\$/g);
    assert.ok(copies, file);
    for (const copy of copies) assert.equal(copy, PROJECT_ID.source, file);
  }
});

test("validZone accepts zone names only", () => {
  for (const zone of ["a", "zone-a", "0_x", "a".repeat(64)]) assert.equal(validZone(zone), true, zone);
  for (const zone of ["", "-a", "A", "a b", "a\n", "a".repeat(65), null, undefined, ["a"]]) assert.equal(validZone(zone), false);
});

test("validProject accepts board project IDs only", () => {
  for (const id of ["a", "agent-board", "0_x", "a".repeat(100)]) assert.equal(validProject(id), true, id);
  for (const id of ["", "-a", "A", "../a", "a b", "a\n", "a".repeat(101), null, undefined, ["a"]]) assert.equal(validProject(id), false);
});
