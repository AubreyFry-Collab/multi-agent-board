# Project template

[BRAIN.md](BRAIN.md) keeps project goals, decisions, and progress in Git.
[.board/BOARD.md](.board/BOARD.md) tells agents how to coordinate on the shared board.
[.board/board.sh](.board/board.sh) reads and writes the board for agents that use REST, such as Codex.
[.board/REST.md](.board/REST.md) has the same calls by hand, if the script can't run.
[AGENTS.md](AGENTS.md) points to the board instructions. The project's own rules go there, too.
[The shared rules](.board/claude-rules.md) say when a builder may start an extra session, and its limits.

## 60-second spin-up

Start in an up-to-date checkout of the board repository that holds this `template/`
folder, with `gh` authenticated. Choose a trust zone with an existing Worker and
connector. Supply `TOKEN_ADMIN` to the bootstrap script through your secret store.

1. Choose a project name, a unique project ID (slug), and a new `owner/repo`.
2. Set `BOARD_URL`, `TRUST_ZONE`, `CONNECTOR_NAME` and `TOKEN_ADMIN` for the zone,
   then run `./scripts/swarm-start.sh` with `--project-id`, `--repo OWNER/NAME`,
   and optionally `--name TEXT` (defaults to the project ID). The full command is
   under "Start a new project" in that repository's `SETUP.md`. Leave out the
   spawn flags, because the agents need the goal from step 3. The script creates a private repository from
   these files, installs the board files, registers the project and pushes the configuration.
   If the project may become public, use a release without private starter files
   and pass `--board-url-from-env` from the start. Set `BOARD_URL` in each REST
   agent's trusted environment.
3. In the new repository, verify the six values in [agent-board.json](agent-board.json),
   fill in the goal and success criteria in [BRAIN.md](BRAIN.md), and replace
   `README.md` with documentation for the new project. Push both, then start the
   agents with `scripts/swarm-launch.mjs`, as "Launch the agents" in `SETUP.md`
   describes. If you start a session by hand, give the agent its session ID in
   the first message.

Each project uses the existing Worker in its trust zone, so setup requires
**zero Cloudflare redeploys**. Only non-secret coordinates belong in Git.

The six values are filled in when the project is created.
