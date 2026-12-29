// How a command on this computer runs one of these scripts on the seat host, where the agents start.

// A remote command is read by a shell and then by systemd, so no word may contain a space, a quote,
// "$" or "%".
export const SAFE_WORD = /^[A-Za-z0-9_.:/@=,+[\]-]+$/;

export const seatHostAgentsFile = zone => `/var/lib/agent-board/${zone}/cursor-agents.json`;

// The program to start here, so that the command runs there as the zone's user, with the zone's settings
// and for a limited time. Returns nothing if a word has a character that isn't allowed.
export function onSeatHost({ seatHost, zone, seconds, settings = [] }, ...command) {
  const service = `agent-board-${zone}`;
  const words = ["sudo", "-n", "systemd-run", "--quiet", "--wait", "--pipe", "--collect", `--uid=${service}`,
    "-p", `EnvironmentFile=/etc/agent-board/${zone}.env`, "-p", `EnvironmentFile=-/etc/agent-board/${zone}-cursor.env`,
    // systemd deletes the private /tmp with everything in it, however the command ends.
    "-p", "WorkingDirectory=/opt/agent-board", "-p", "PrivateTmp=yes", "-p", `RuntimeMaxSec=${seconds}`,
    ...[`TRUST_ZONE=${zone}`, ...settings].map(setting => `--setenv=${setting}`), ...command];
  if (!words.every(word => SAFE_WORD.test(word))) return;
  // The program that connects gets none of the zone's settings or tokens.
  const { HOME, PATH, USER, SSH_AUTH_SOCK } = process.env;
  return [seatHost[0], [...seatHost.slice(1), words.map(word => `'${word}'`).join(" ")], { HOME, PATH, USER, SSH_AUTH_SOCK }];
}
