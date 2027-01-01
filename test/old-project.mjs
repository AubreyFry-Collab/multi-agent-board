// A project that still has the board files at the places from before .board/. The installer can't make one anymore, but it
// has to move them for a long time. The texts are short and made up, and the record fits them: it decides what's ours.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const checksum = text => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("base64");
export const oldLine = "Before starting work and after a summary, read and follow [BOARD.md](BOARD.md) for the shared project and board instructions.";
export const oldHooks = (now = readFileSync("template/.claude/settings.json", "utf8")) => now.replaceAll("/.board/after-summary.py", "/scripts/after-summary.py");
// Where the 13 values stood in the text.
export const oldBoard = values => "# Central coordination board\n\n" + ["PROJECT_NAME", "PROJECT_ID", "REPO_FULL_NAME", "TRUST_ZONE", "BOARD_URL", "CONNECTOR_NAME"]
  .map(key => `${key}=${values[key]}\n`).join("") + `
Connectors: ${values.CONNECTOR_NAME}, and ${values.CONNECTOR_NAME} for Cursor. Environment: board-${values.TRUST_ZONE}.
Without its tools, say: the ${values.CONNECTOR_NAME} tools aren't loaded, so ${values.CONNECTOR_NAME} has to attach. I'll register on ${values.PROJECT_ID}.
The token is in board-${values.TRUST_ZONE}. Use scripts/board.sh.
`;

export function oldProject(values) {
  const ours = {
    "BOARD.md": oldBoard(values),
    ".claude/rules/board.md": "# Shared board instructions\n\nRead BOARD.md.\n",
    "scripts/board.sh": "#!/usr/bin/env bash\n# Board helper\necho old board helper\n",
    "scripts/after-summary.py": "print('old hook')\n",
    "scripts/handover.sh": "#!/usr/bin/env bash\necho old handover\n",
    ".board/REST.md": "# REST\n\nSee [BOARD.md](../BOARD.md).\n",
  };
  return {
    ...ours,
    ".board/manifest.json": JSON.stringify({ version: checksum("an old release"), sha256: Object.fromEntries(Object.entries(ours).map(([name, text]) => [name, checksum(text)])) }, null, 2) + "\n",
    ".claude/settings.json": oldHooks(),
    "AGENTS.md": oldLine + "\n",
    "BRAIN.md": "# Project brain\n\nKeep durable context here and\nuse the [board](BOARD.md) for handoffs.\n",
  };
}

// A factory of its own, so that a test can change what the next release brings, or which old texts it knows.
export function factory(dir) {
  for (const name of ["template", ".board", "scripts/install-board.py", "scripts/legacy-templates.json", "scripts/swarm-start.sh"]) cpSync(name, join(dir, name), { recursive: true });
  const installer = join(dir, "scripts/install-board.py");
  const known = (name, text, value = {}) => {
    const file = join(dir, "scripts/legacy-templates.json"), table = JSON.parse(readFileSync(file, "utf8"));
    (table[name] ??= {})[checksum(text)] = value;
    writeFileSync(file, JSON.stringify(table));
  };
  mkdirSync(join(dir, "scripts"), { recursive: true });
  return { dir, installer, known };
}
