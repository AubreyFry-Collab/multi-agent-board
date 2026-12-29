// Used by both the Worker and the Node wake client.
const claude = /^session_[A-Za-z0-9_-]+$/;
const codex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const other = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

// Validate the full Cloud Agent ID before using it in a Cursor API path.
/** @param {unknown} id */
export function validCursorAgentId(id) {
  return typeof id === "string" && /^bc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/**
 * @param {string} harness
 * @param {unknown} id
 */
export function validSession(harness, id) {
  const pattern = harness === "claude" ? claude : harness === "codex" ? codex : other;
  return typeof id === "string" && id.length <= 200 && pattern.test(id);
}
