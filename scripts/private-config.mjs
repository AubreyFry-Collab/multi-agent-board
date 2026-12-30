#!/usr/bin/env node
// Optional zone and account defaults from private/config.json, which stays out of public copies.
// Without that file the scripts use generic zones and the caller's own Git identity.
// BOARD_PRIVATE_CONFIG selects another file, which must then exist. A template/ folder beside
// the file holds extra files for new projects, such as account rules.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validZone } from "../src/rules.mjs";

const GENERIC_ZONES = { "zone-a": {}, "zone-b": {}, "zone-c": {}, "zone-d": {} };
const LOGIN = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const LINE = /^[^\r\n]*\S[^\r\n]*$/;
// What seat_defaults can hold for each agent. The launchers check the values.
const CLAUDE_SETTINGS = ["model", "effort", "permission_mode", "environment"];
const SEAT_SETTINGS = {
  claude1: CLAUDE_SETTINGS, claude2: CLAUDE_SETTINGS, codex: ["model", "effort"], cursor: ["model", "params"],
};
// One word that cannot be read as an option.
const WORD = /^[^\s-]\S*$/;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const optional = (value, pattern) => value === undefined || matches(value, pattern);
const identity = value => isObject(value) && matches(value.name, LINE) && matches(value.email, LINE);
const validSeat = ([agent, seat]) => Object.hasOwn(SEAT_SETTINGS, agent) && isObject(seat)
  && Object.entries(seat).every(([setting, value]) => SEAT_SETTINGS[agent].includes(setting)
    && (setting === "params"
      ? Array.isArray(value) && value.every(param => isObject(param) && matches(param.id, /^[^\s=]+$/) && matches(param.value, /^\S+$/))
      : matches(value, WORD)));
// The same options that the seat's launcher takes, separated by spaces.
const seatOptions = ({ params = [], ...settings } = {}) => [
  ...Object.entries(settings).flatMap(([setting, value]) => ["--" + setting.replace("_", "-"), value]),
  ...params.flatMap(({ id, value }) => ["--param", `${id}=${value}`]),
].join(" ");

export function loadPrivateConfig(env = process.env) {
  const chosen = env.BOARD_PRIVATE_CONFIG;
  const file = chosen ? resolve(chosen) : fileURLToPath(new URL("../private/config.json", import.meta.url));
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (chosen || error.code !== "ENOENT") throw new Error("private_config_invalid");
    config = {};
  }
  const { config_dir, seat_host, zones = GENERIC_ZONES, accounts = [], default_identity, seat_defaults = {} } =
    isObject(config) ? config : { zones: null };
  if (!isObject(zones) || !Object.entries(zones).every(([name, zone]) => validZone(name)
      && isObject(zone) && optional(zone.github_token_env, ENV_NAME))
    || !Array.isArray(accounts) || !accounts.every(account => identity(account)
      && Array.isArray(account.owners) && account.owners.every(owner => matches(owner, LOGIN))
      && optional(account.github_token_env, ENV_NAME) && optional(account.collaborator, LOGIN))
    || (default_identity !== undefined && !identity(default_identity))
    || !isObject(seat_defaults) || !Object.entries(seat_defaults).every(validSeat)
    || (config_dir !== undefined && !(typeof config_dir === "string" && isAbsolute(config_dir)))
    // The program that runs a command on the seat host, and its first arguments.
    || (seat_host !== undefined && !(Array.isArray(seat_host) && matches(seat_host[0], WORD)
      && seat_host.every(word => matches(word, LINE))))) {
    throw new Error("private_config_invalid");
  }
  return { config_dir, seat_host, zones, accounts, default_identity, seat_defaults, template_dir: join(dirname(file), "template") };
}

// For shell callers: check the zone, then print one value per line in a fixed order.
// The folder comes last because it is never empty and $(...) drops trailing empty lines.
const entry = process.argv[1];
if (entry && existsSync(entry) && import.meta.filename === realpathSync(entry)) {
  const [zone, owner = ""] = process.argv.slice(2);
  try {
    const { zones, accounts, default_identity, seat_defaults, template_dir } = loadPrivateConfig();
    if (!Object.hasOwn(zones, zone)) throw new Error("Unknown trust zone");
    const account = accounts.find(a => a.owners.some(name => name.toLowerCase() === owner.toLowerCase()));
    const tokens = [...Object.values(zones), ...accounts].map(entry => entry.github_token_env).filter(Boolean);
    console.log([
      zones[zone].github_token_env, account?.name, account?.email, account?.github_token_env, account?.collaborator,
      default_identity?.name, default_identity?.email, [...new Set(tokens)].join(" "),
      ...Object.keys(SEAT_SETTINGS).map(agent => seatOptions(seat_defaults[agent])), template_dir,
    ].map(value => value ?? "").join("\n"));
  } catch (error) {
    console.error(error.message === "private_config_invalid" ? "Invalid private config file" : error.message);
    process.exitCode = 1;
  }
}
