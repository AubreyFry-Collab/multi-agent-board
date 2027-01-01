# Check a poller server

Start with a fresh Ubuntu 24.04 x86-64 server. These commands are for an administrator with sudo.
Install Git and the distribution Python first. If you are already root, omit both uses of
`sudo` in this first command.

```bash
sudo apt-get update && sudo apt-get install -y --no-install-recommends ca-certificates git python3
```

As your ordinary user, replace `REPOSITORY-URL` with the HTTPS clone URL of the trusted
public release that contains this guide. Leave out credentials.

```bash
git clone --depth 1 -- REPOSITORY-URL board-source
```

Review the checkout and verify the release with its owner. Then run the checker.

```bash
cd board-source && scripts/setup-server.sh --zone zone-a
```

Use the same zone name as the board. Run the last command from the parent directory only once.
Inside the checkout, repeat just `scripts/setup-server.sh --zone zone-a`.
If permissions hide a step, use `sudo scripts/setup-server.sh --zone zone-a` from a verified
administrator-controlled copy. Never run a checkout writable by other users as root.

## Reading the report

Without `--apply` the checker only inspects local state. It never installs, restarts, connects
to a board, asks for a key or runs an installed CLI. An exit code of zero means the report
completed. Invalid arguments return a nonzero exit code. Each line has a status, a stable
step name and a message. Read the first two words to process it automatically.

| Status | Meaning |
| --- | --- |
| `ok` | The stated local check passed. This does not prove the board is reachable. |
| `missing` | A required local component is absent. |
| `conflict` | Stop and inspect an unexpected installation, owner, mode or service state. |
| `unknown` | The checker could not tell. An inaccessible path may exist. |
| `unsupported` | The host differs from the target. The remaining checks are informational. |
| `later` | The named prerequisites are unavailable. Check them before trying this step. |
| `info` | A reminder, such as when an unused login expires. |
| `manual` | A command for the administrator. The checker never runs it. |
| `next` | Suggested step, count of missing steps and the relevant heading in SETUP.md. |

The last line starts with `next`. Resolve conflicts and unknowns before installing anything.
The count covers lines marked `missing`, so several absent packages count as one step.
An unsupported platform or service manager still needs attention before the poller can run.
On a fresh container you might see `next packages 11 missing steps. See SETUP.md under 'board poller'.`
That heading describes the prerequisites. To install the first three steps, see below.

Use [the setup guide](../SETUP.md) to deploy the board and configure the host. Each zone
requires a separate service account and private home. Verify the pins and binaries before
using the printed login commands in an interactive terminal. Sign in through your browser.
Never copy credentials between zones. A Codex login can expire after ten days without use.
There is no automatic keep-alive here. The zone settings check examines permissions only.
The checker reads the separate public Claude binary selector to locate the executable.
It never inspects your login status.
The health command reports the last run. A blank timestamp means it has not run yet.

Node.js 22.19.0 or newer can live in `/usr/local/bin` or `/usr/bin`. The checker reads
headers or package metadata and never runs Node. A root-owned checkout with the five
poller files can pass without a `.deployed-sha` marker. In that case the version is unknown.
Neither the marker nor a successful local check proves which release you have.

## Install the first three steps

Only on a fresh Ubuntu 24.04 x86-64 host, an administrator can add the missing base
packages, Node.js and the poller code. Inspection remains the default. Use a **separate,
trusted, root-owned clone** in a path only root can change. Verify the release and its
full commit ID independently before running code as root. Replace `REPOSITORY-URL`
with the trusted HTTPS URL and use a new destination.

```bash
sudo git clone --depth 1 -- REPOSITORY-URL /opt/board-source
sudo git -C /opt/board-source rev-parse HEAD
```

Stop if the commit differs from the verified one. After reviewing the checkout,
inspect, install, then inspect again.

```bash
sudo /opt/board-source/scripts/setup-server.sh --zone zone-a
sudo /opt/board-source/scripts/setup-server.sh --zone zone-a --apply
sudo /opt/board-source/scripts/setup-server.sh --zone zone-a
```

- Resolve any `conflict` or `unknown` first. The installer checks ownership and compares
  the scripts and five release files against the selected Git commit. Keep the clone
  and destination directories under administrator control throughout the run.
- If Node is absent, the installer selects the latest Linux x64 Node 24 archive and
  checks its SHA-256 against the vendor's list over HTTPS before installing anything.
  This assumes a trusted connection to the vendor. It installs the runtime and version
  header only. It leaves an existing compatible Node alone. You still need npm
  separately for tools that require it, including the Codex updater.
- Ubuntu's package manager installs missing packages and their dependencies.
  Only `apt-get install` waits up to two minutes for the `dpkg` lock. A busy
  package list or archive lock can stop the run immediately. Let Ubuntu finish
  any updates, inspect again and repeat the command after resolving the cause.
  A completed step stays installed. The installer never updates an existing release.
- The five poller files and their commit ID in `.deployed-sha` appear together in
  `/opt/agent-board`. This is a real directory. The installer creates no zone user,
  login, service or secret. Those later steps still appear in the report.

The installer prints `checking node` before downloading Node and `verified` after checking
the archive. Each installation step starts with `installing` and ends with `installed`. Errors start with `error` and stop the run. Repeating a completed installation skips
the downloads and writes. The remaining steps still need your attention.

## Upgrades

The installer creates a release directory in `/opt/agent-board` without a Git checkout.
It supports first installation only. Changing the source clone at `/opt/board-source`
leaves the installed files alone. A different commit ID stops `--apply` even when all
five files are identical. Keep the original verified clone for repeats.

An upgrade command for this layout is still planned. Until then, keep the installed
release in place and use your administrator's reviewed deployment procedure for any
upgrade. Never remove the marker or delete the release to force a repeat. The checkout
instructions in `SETUP.md` apply only to hosts installed from a Git checkout.

## Testing the checker

Run `bash test/setup-server.sh` from a checkout with Docker. It builds a throwaway
Ubuntu image with no host mounts. It substitutes a local Git fixture for the release
repository and runs the checker without network access. A separate workflow uses the
runner's systemd to exercise the service restrictions. It requires no login or live zone.

Run `bash test/setup-server-apply.sh` to test installation in disposable containers.
The success case requires Ubuntu repositories and the official Node download service.
The failure cases use no network. Neither test mounts the host or contacts a board.
