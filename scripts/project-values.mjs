#!/usr/bin/env node
// The six values that connect a project with its board. A project that has moved to .board/ has them in agent-board.json
// at the top. Before that, they're in BOARD.md. Without a move, nothing here is used.
import { constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";

export const VALUES_FILE = "agent-board.json";
export const KEYS = ["BOARD_URL", "TRUST_ZONE", "PROJECT_ID", "CONNECTOR_NAME", "PROJECT_NAME", "REPO_FULL_NAME"];
const letters = name => name.toUpperCase().replace(/[^A-Z]/g, "");

// Other fields don't matter, so that this version still reads a file with something new in it. But each of the six has to
// be there exactly once and in plain letters. Otherwise a person, or an agent that searches for the name, could find
// another value than the one that counts. No message ever shows a value.
export function parseValues(bytes) {
  let text, data;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    data = JSON.parse(text);
  } catch { throw new Error(`${VALUES_FILE} is not valid JSON in UTF-8`); }
  const fields = [...text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?/g)].filter(([, , colon]) => colon).map(([, name]) => name);
  return Object.fromEntries(KEYS.map(key => {
    if (data === null || !Object.hasOwn(data, key)) throw new Error(`${VALUES_FILE} has no ${key}`);
    const same = fields.filter(name => letters(JSON.parse(name).normalize("NFKC")) === letters(key));
    if (same.length !== 1 || same[0] !== `"${key}"`) throw new Error(`${VALUES_FILE} needs ${key} exactly once, written just like that`);
    const value = data[key];
    // The two names can be in any language and have emoji. Only what breaks a line or turns the direction around is refused.
    const usable = key.endsWith("_NAME") && key !== "REPO_FULL_NAME" ? /^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+$/u : /^[ -~]+$/;
    if (typeof value !== "string" || !value.trim() || !usable.test(value) || /\{\{|\}\}/.test(value)) throw new Error(`${VALUES_FILE} has an invalid ${key}`);
    return [key, value];
  }));
}

// The values of the project in this folder. It follows no link.
export function readValues(folder = ".") {
  const file = `${folder}/${VALUES_FILE}`;
  let bytes;
  try {
    if (!lstatSync(file).isFile()) throw new Error();
    bytes = readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  } catch { throw new Error(`${VALUES_FILE} can't be read`); }
  return parseValues(bytes);
}

// For swarm-start.sh: one KEY=value on each line, as in BOARD.md.
const entry = process.argv[1];
if (entry && existsSync(entry) && import.meta.filename === realpathSync(entry)) {
  try {
    console.log(Object.entries(readValues()).map(([key, value]) => `${key}=${value}`).join("\n"));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
