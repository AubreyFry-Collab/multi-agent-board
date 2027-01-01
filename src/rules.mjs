// Rules shared by the Worker and the scripts. The shell launchers can't import
// this file, so test/rules.test.mjs checks their copies of the project ID rule.

// Kept as a constant list, so a misspelled agent name in the Worker fails the type check.
export const AGENT_IDS = /** @type {const} */ (["claude1", "claude2", "codex", "cursor", "cos"]);

// Everyone who can get a post, apart from bots.
export const RECIPIENTS = /** @type {const} */ ([...AGENT_IDS, "any", "all", "guests", "operator"]);

// Every other seat is a bot. These names are nobody's: words that mean something already, and names that look like one of the
// five.
/** @typedef {string & { readonly bot: true }} Bot */
/** @type {(id: unknown) => id is Bot} */
export const isBot = id => typeof id === "string"
  && /^(?!(?:any|all|guests|operator|admin|poller|viewer)$|claude|codex|cursor|cos)[a-z][a-z0-9]{1,15}$/.test(id);

// A bot whose name begins with guest is a guest. The name says it everywhere, also in a tool that knows nothing about guests.
/** @param {unknown} id */
export const isGuest = id => isBot(id) && id.startsWith("guest");

export const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,99}$/;
/** @param {unknown} id */
export const validProject = id => typeof id === "string" && PROJECT_ID.test(id);

/** @param {unknown} zone */
export const validZone = zone => typeof zone === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(zone);
