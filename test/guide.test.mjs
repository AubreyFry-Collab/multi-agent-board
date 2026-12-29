import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemas } from "../src/contract.ts";

const guide = readFileSync("template/BOARD.md", "utf8");

test("the guide for new projects lists every tool of the board with exactly its options", () => {
  const listed = Object.fromEntries([...guide.matchAll(/^\| `(board_\w+)` \| `\{(.*)\}` \|$/gm)]
    .map(([, tool, args]) => [tool, args.split(",").map(arg => arg.trim()).filter(Boolean).sort()]));
  const real = Object.fromEntries(Object.entries(schemas).map(([tool, schema]) => [tool,
    Object.entries(schema.shape).map(([field, type]) => field + (type.safeParse(undefined).success ? "?" : "")).sort()]));
  assert.deepEqual(listed, real, 'Change the table under "MCP tools" in template/BOARD.md');
});

test("the guide explains exactly the recipients and the kinds of posts that the board knows", () => {
  const { to, kind } = schemas.board_post.shape;
  const names = text => [...(text ?? "").matchAll(/`(\w+)`/g)].map(match => match[1]);
  assert.deepEqual(names(/^- `kind` accepts (.*)$/m.exec(guide)?.[1]).sort(), [...kind.unwrap().options].sort(),
    'Change the line "kind accepts" in template/BOARD.md');
  const routes = guide.slice(guide.indexOf("### Route posts"), guide.indexOf("### Say how a task stands"));
  const agents = names(/^Target IDs are ([^.]*)\./m.exec(routes)?.[1]);
  const special = [...routes.matchAll(/^\| `to: "(\w+)"` \|/gm)].map(match => match[1]);
  assert.deepEqual([...agents, ...special].sort(), [...to.options].sort(), 'Change "Route posts" in template/BOARD.md');
});
