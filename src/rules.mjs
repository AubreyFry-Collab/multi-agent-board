// Rules shared by the Worker and the scripts. The shell launchers can't import
// this file, so test/rules.test.mjs checks their copies of the project ID rule.

// Kept as a constant list, so a misspelled agent name in the Worker fails the type check.
export const AGENT_IDS = /** @type {const} */ (["claude1", "claude2", "codex", "cursor", "cos"]);

export const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,99}$/;
/** @param {unknown} id */
export const validProject = id => typeof id === "string" && PROJECT_ID.test(id);

/** @param {unknown} zone */
export const validZone = zone => typeof zone === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(zone);
