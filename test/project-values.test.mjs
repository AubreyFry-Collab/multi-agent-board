import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parseValues } from "../scripts/project-values.mjs";

const parse = text => parseValues(Buffer.from(text));
const values = {
  BOARD_URL: `https://${randomUUID()}.invalid`, TRUST_ZONE: "zone-a", PROJECT_ID: "sample", CONNECTOR_NAME: "example connector",
  PROJECT_NAME: "Größe & \"B\" 2.0", REPO_FULL_NAME: "example/sample",
};
const text = JSON.stringify(values, null, 2);

test("the six values come out of agent-board.json whatever its order, and other fields don't matter", () => {
  assert.deepEqual(parse(text), values);
  const more = { later: { list: [1, "PROJECT_ID", null] }, ...Object.fromEntries(Object.entries(values).reverse()), "note: x": "BOARD_URL: y" };
  assert.deepEqual(parse(JSON.stringify(more).replaceAll("/", "\\/")), values);
  assert.deepEqual(parse(text.replaceAll("\n", "\r\n")), values);
});

test("the two names can be in any language and have emoji, and a file from Windows can begin with a byte order mark", () => {
  for (const name of ["👩‍💻 Tools", "کتاب‌خانه", "ශ්‍රී ලංකා", "日本語", "e\u0301", "\u{1faeb}", "a = b", "$(id) `id` \\", "PROJECT_ID=other"]) {
    for (const key of ["PROJECT_NAME", "CONNECTOR_NAME"]) assert.equal(parse(JSON.stringify({ ...values, [key]: name }))[key], name);
  }
  assert.deepEqual(parse("\ufeff" + text), values);
  assert.equal(parse(JSON.stringify({ ...values, BOARD_URL: "from the environment" })).BOARD_URL, "from the environment");
});

test("a file with a missing, repeated or unusable value is refused, and the message never shows a value", () => {
  for (const key of Object.keys(values)) {
    const { [key]: value, ...rest } = values;
    assert.throws(() => parse(JSON.stringify(rest)), { message: `agent-board.json has no ${key}` });
    assert.throws(() => parse(JSON.stringify({ ...rest, more: { [key]: value } })), { message: `agent-board.json has no ${key}` });
    // The last one counts for JSON, but a person or a search for the name may find the first one. Some only look the same.
    const once = { message: `agent-board.json needs ${key} exactly once, written just like that` };
    for (const name of [key, key.replace("_", "\\u005f"), key.toLowerCase(), key + " ", key.replace("_", "-"), key.replace("_", "\u200b_"), key.replace("O", "\uff2f")]) {
      assert.throws(() => parse(text.replace("{", `{ "${name}" : "secret",`)), once, name);
      assert.throws(() => parse(text.replace("{", `{ "more": [{ "${name}": "secret" }],`)), once, name);
    }
    assert.throws(() => parse(text.replace(key, key.replace("_", "\\u005f"))), once);
    const invalid = { message: `agent-board.json has an invalid ${key}` };
    for (const bad of ["", "  ", null, 7, ["secret"], { secret: 1 }, "secret\nPROJECT_ID=other", "secret\r", "secret\0", "secret\u2028", "secret\u202e", "secret\ud800", `{{${key}}}`]) {
      assert.throws(() => parse(JSON.stringify({ ...values, [key]: bad })), invalid);
    }
    // Bash takes this K for a k, and nobody sees the difference.
    if (!["PROJECT_NAME", "CONNECTOR_NAME"].includes(key)) assert.throws(() => parse(JSON.stringify({ ...values, [key]: "example/\u212ait" })), invalid);
  }
  for (const bad of ["", "secret", "{", text + "secret", `// secret\n${text}`, text.replace(/\n}$/, ",\n}"), Buffer.from(text, "latin1"), Buffer.from(text, "utf16le")]) {
    assert.throws(() => parse(bad), { message: "agent-board.json is not valid JSON in UTF-8" });
  }
  for (const bad of ["null", "[]", "7", '"secret"', JSON.stringify([values])]) assert.throws(() => parse(bad), { message: "agent-board.json has no BOARD_URL" });
});

test("as a command, it prints one KEY=value line each, follows no link and shows nothing of a file that it can't use", t => {
  const dir = mkdtempSync(join(tmpdir(), "values-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [resolve("scripts/project-values.mjs")], { cwd: dir, encoding: "utf8", timeout: 5000 });
    return { status, stdout, stderr };
  };
  const failed = stderr => ({ status: 1, stdout: "", stderr: stderr + "\n" });
  assert.deepEqual(run(), failed("agent-board.json can't be read"));
  writeFileSync(join(dir, "agent-board.json"), text);
  assert.deepEqual(run(), { status: 0, stderr: "", stdout: Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join("") });
  writeFileSync(join(dir, "agent-board.json"), "secret");
  assert.deepEqual(run(), failed("agent-board.json is not valid JSON in UTF-8"));
  rmSync(join(dir, "agent-board.json"));
  writeFileSync(join(dir, "other.json"), text);
  symlinkSync("other.json", join(dir, "agent-board.json"));
  assert.deepEqual(run(), failed("agent-board.json can't be read"));
  // Reading this one would wait forever.
  rmSync(join(dir, "agent-board.json"));
  assert.equal(spawnSync("mkfifo", [join(dir, "agent-board.json")]).status, 0);
  assert.deepEqual(run(), failed("agent-board.json can't be read"));
});
