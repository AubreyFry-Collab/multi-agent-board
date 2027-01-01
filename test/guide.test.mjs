import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recipients, schemas } from "../src/contract.ts";

const guide = readFileSync(".board/BOARD.md", "utf8"), calls = readFileSync(".board/REST.md", "utf8");
const section = (text, name) => text.split(/^(?=## )/m).find(part => part.startsWith(`## ${name}\n`));

test("every agent can read the guide in one go, and it names each script that already does something for it", () => {
  // Everybody reads all of it, also after each summary. What only some need belongs in a file of its own. Our part stays below
  // 38,000 characters, so that a factory has room for rules of its own.
  assert.ok(guide.length <= 42_000, `.board/BOARD.md has ${guide.length} characters. Move or cut something before you raise this limit`);
  const table = section(guide, "What's already taken care of");
  for (const name of readdirSync(".board").filter(name => /\.(?:sh|py)$/.test(name))) {
    assert.ok(table.includes("`.board/" + name + "`"), `Say in "What's already taken care of" what .board/${name} does, or a new agent builds it again`);
  }
});

test("links between the shared files lead to a file and a heading that exist", () => {
  const anchors = text => [...text.matchAll(/^#+ (.*)$/gm)].map(([, title]) => title.toLowerCase().replace(/[^\w\- ]/g, "").replaceAll(" ", "-"));
  for (const name of ["BOARD.md", "REST.md", "claude-rules.md"]) {
    const text = readFileSync(join(".board", name), "utf8");
    for (const [, path, anchor] of text.matchAll(/\]\((?!https?:)([^)#]*)(?:#([^)]*))?\)/g)) {
      // What's one folder up belongs to the project, and a factory doesn't have all of it. test/new-layout.test.mjs looks
      // at those links in a real project.
      if (path.startsWith("../")) continue;
      const file = join(".board", path || name);
      assert.ok(existsSync(file), `${name} links to ${path}`);
      if (anchor) assert.ok(anchors(readFileSync(file, "utf8")).includes(anchor), `${name} links to ${path}#${anchor}`);
    }
  }
  // Chapters that are named in quotes, also by the helper.
  const titles = [...(guide + calls).matchAll(/^#+ (.*)$/gm)].map(([, title]) => title), helper = readFileSync(".board/board.sh", "utf8");
  for (const [, name] of (calls + helper).matchAll(/"([A-Z][\w ]+)"(?=(?: and\s+"[\w -]+")? in \[?(?:BOARD|\.board))/g)) assert.ok(titles.includes(name) || guide.includes(`**${name},**`), name);
});

test("the calls by hand cover every tool", () => {
  const listed = [...section(calls, "Every tool as a REST call").matchAll(/^\| `(board_\w+)` \| `/gm)].map(match => match[1]);
  assert.deepEqual(listed.sort(), Object.keys(schemas).sort());
});

test("the guide for new projects lists every tool of the board with exactly its options", () => {
  const listed = Object.fromEntries([...guide.matchAll(/^\| `(board_\w+)` \| `\{(.*)\}` \|$/gm)]
    .map(([, tool, args]) => [tool, args.split(",").map(arg => arg.trim()).filter(Boolean).sort()]));
  const real = Object.fromEntries(Object.entries(schemas).map(([tool, schema]) => [tool,
    Object.entries(schema.shape).map(([field, type]) => field + (type.safeParse(undefined).success ? "?" : "")).sort()]));
  assert.deepEqual(listed, real, 'Change the table under "MCP tools" in .board/BOARD.md');
});

test("the guide explains exactly the recipients and the kinds of posts that the board knows", () => {
  const { kind } = schemas.board_post.shape;
  const names = text => [...(text ?? "").matchAll(/`(\w+)`/g)].map(match => match[1]);
  assert.deepEqual(names(/^- `kind` accepts (.*)$/m.exec(guide)?.[1]).sort(), [...kind.unwrap().options].sort(),
    'Change the line "kind accepts" in .board/BOARD.md');
  const routes = guide.slice(guide.indexOf("### Route posts"), guide.indexOf("### Say how a task stands"));
  const agents = names(/^Target IDs are ([^.]*)\./m.exec(routes)?.[1]);
  const special = [...routes.matchAll(/^\| `to: "(\w+)"` \|/gm)].map(match => match[1]);
  assert.deepEqual([...agents, ...special].sort(), [...recipients].sort(), 'Change "Route posts" in .board/BOARD.md');
  assert.match(routes, /Every other name in\s`board_list_agents` is a bot/);
});
