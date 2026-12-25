# Project template

[BRAIN.md](BRAIN.md) keeps project goals, decisions, and progress in Git.
[BOARD.md](BOARD.md) tells agents how to coordinate on the shared board.
[AGENTS.md](AGENTS.md) and [CLAUDE.md](CLAUDE.md) give agents the same starting point.
[CLAUDE.md](CLAUDE.md) also says when a builder may start an extra session, and its limits.

## 60-second spin-up

First put the contents of this folder in the root of a repository you control and mark that repository as a GitHub template. The launcher creates projects from that template repository.

Start in an Agent Board scripts checkout with `gh` authenticated.
Choose a trust zone with an existing Worker and connector. Supply `TOKEN_ADMIN`
to the bootstrap script through your secret store.

1. Choose a project name, a unique project ID (slug), and a new `owner/repo`.
2. Run `./scripts/swarm-start.sh` with `--project-id`, `--owner`, `--repo OWNER/NAME`
   and `--template OWNER/NAME`, plus the trust zone's `BOARD_URL`, `TRUST_ZONE`,
   `CONNECTOR_NAME` and `TOKEN_ADMIN`. Add `--env ENV_ID` when spawning Codex.
   The full command is under "Start a new project" in SETUP.md in the Agent Board
   repository. The script runs
   `gh repo create --template your-org/your-repo` to create the
   private repository, registers the project with `POST /api/projects`, then
   fills in and pushes [BOARD.md](BOARD.md). Start Claude or Codex agents with
   `--spawn-claude` or `--spawn-codex`, which deliver each agent's session ID.
3. In the new repository, verify the six coordinates in [BOARD.md](BOARD.md),
   fill in the goal and success criteria in [BRAIN.md](BRAIN.md), and replace
   `README.md` with documentation for the new project. Start agents with the
   spawn flags above. If you start a session by hand, give the agent its session
   ID in the first message.

Each project uses the existing Worker in its trust zone, so setup requires
**zero Cloudflare redeploys**. Only non-secret coordinates belong in Git.

The launcher fills in the `BOARD.md` placeholders when it creates the project.
