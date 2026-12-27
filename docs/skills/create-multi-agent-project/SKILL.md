---
name: "Create multi-agent project"
description: "Use when creating a new multi-agent project repo or onboarding an existing repo onto the shared project board (checks account ownership, runs swarm-start.sh, spawns cloud sessions, and guides the Claude turn-1 UI handoff)."
---
# Create multi-agent project

Use when creating or onboarding a repository onto the shared multi-agent project board (a brand-new repo from the `template/` folder in `agent-board`, or attaching an existing/cloned repo).

## 1. Resolve owner & account identity

Confirm the GitHub owner and the Cloudflare account responsible for the zone. Check the deployment's account rules and `private/config.json` when available. Without account settings the launcher uses the caller's Git identity. Confirm the author and committer before creating anything. Use only the credentials intended for this owner. Never store tokens in Git config or remote URLs or change global Git settings.

Never include a `Co-authored-by:` trailer on commits landing on `main`.

## 2. Short intake (ask only what isn't already stated)

Confirm these inputs before running bootstrap:

1. **Trust zone:** select the configured zone for this owner, for example `zone-a`.
2. **Repo mode:**
   - **New repo** (`swarm-start.sh` makes the first commit locally, creates an empty private repo and pushes the files from `template/`, including an Apache 2.0 `LICENSE`, plus any configured account rules in `ACCOUNTS.md` and the commit identity workflow from `private/template/`).
   - **Existing GitHub repo** (`--existing-repo` mode: clones the existing repo into an unused `PARENT/NAME` directory and adds `BOARD.md` plus any missing `BRAIN.md`, `AGENTS.md`, `CLAUDE.md` and, when available, `ACCOUNTS.md` without overwriting existing project files).
3. **Coordinates:** project name, unique slug (`project_id`, lowercase `[a-z0-9_-]`), and `owner/repo`.
4. **Initial goal:** collect the goal and success criteria. Write them in `BRAIN.md` unless it points to `.project/PROJECT-BRAIN.md`, in which case edit the latter.
5. Identify the host for each seat and check for live sessions before launching anything.

## 3. Choose where to run the launcher

1. **Update the `agent-board` checkout on each host first.** New projects are built from its local files, so an old checkout produces old files. On `main`, run `git pull --ff-only origin main`. If that fails, use a fresh clone instead of resetting the checkout. Use the owner's GitHub credentials from step 1.
2. Set `BOARD_URL`, `TRUST_ZONE` and `CONNECTOR_NAME` for the same zone on both hosts. Keep `TOKEN_ADMIN` on the host registering the project.
3. Verify `BOARD_URL` against the owning Cloudflare account before authenticating.
4. Run `./scripts/swarm-start.sh` from the `agent-board` checkout:

New repositories require authenticated `gh`, with a token that may push workflow files (`workflow` scope, or Workflows write access on a fine-grained token). If a new repository was created but setup stopped before registration finished, follow the launcher's message to finish with `--existing-repo` and another parent directory. For an existing repository, add `--existing-repo` to the registration command. Plain Git with `GH_TOKEN` works without `gh` in this mode.

Never print tokens or secrets. The launcher reports missing requirements before making changes. On the launch host, prepare both Claude accounts, the Codex environment ID and the Cursor zone key and agents file. When `TOKEN_COS` is set, the launcher registers `cos` as idle. In a split setup, only the orchestrator usually has `TOKEN_COS`, so it registers `cos` during project setup. The seat host then reports registration as pending because it lacks the token. Check the board's agent list before asking CoS to register separately.

### One host

Run once to create the repository, register the project, push the configured board and launch the seats. For an existing repo, add `--existing-repo` to this command.

```bash
./scripts/swarm-start.sh --project-id "$PROJECT_ID" --repo "$REPO_FULL_NAME" \
  --name "$PROJECT_NAME" --directory "$PARENT_DIRECTORY" \
  --spawn-claude 1 --spawn-claude 2 --spawn-codex --env "$ENV_ID" \
  --spawn-cursor --cursor-agents-file "$CURSOR_AGENTS_FILE"
```

Agents start with the saved `seat_defaults` from `private/config.json`, or their account's own settings when nothing is saved. If the owner asks for another model, effort level or permission mode, add the options from [Model, effort and permission mode](../../../SETUP.md#model-effort-and-permission-mode) to the command that launches the seats. Don't choose these for the owner.

### Split hosts

On the orchestrator, register and push without any spawn flags. This example onboards an existing repository. Omit `--existing-repo` for a new one.

```bash
./scripts/swarm-start.sh --existing-repo --project-id "$PROJECT_ID" \
  --repo "$REPO_FULL_NAME" --name "$PROJECT_NAME" --directory "$PARENT_DIRECTORY"
```

Verify the pushed `BOARD.md` has all six coordinates filled in and no placeholders. On the seat host, use the same project and repo with a local parent directory.

```bash
./scripts/swarm-start.sh --project-id "$PROJECT_ID" --repo "$REPO_FULL_NAME" \
  --seats-only --directory "$PARENT_DIRECTORY" \
  --spawn-claude 1 --spawn-claude 2 --spawn-codex --env "$ENV_ID" \
  --spawn-cursor --cursor-agents-file "$CURSOR_AGENTS_FILE"
```

`--seats-only` requires a registered project and configured `BOARD.md`. It reuses a matching checkout or clones the repo. Cloning requires `gh` or `GH_TOKEN` on the seat host. An existing checkout needs neither. The mode skips project registration, template copies, invitations, commits and pushes. It needs no `TOKEN_ADMIN` and cannot be combined with `--existing-repo`.

## 4. Verify the project and all five seats

Board registration alone does not finish onboarding.

1. Check all six coordinates in the pushed `BOARD.md`. If `.project/PROJECT-BRAIN.md` exists and root `BRAIN.md` was absent, the launcher creates a pointer instead of copying the blank template. Record the goal in the live file from step 2. Update the new project's README as appropriate and push follow-up edits under the owner's commit identity.
2. Check the final status for each seat. A seat marked `failed` may still have a live session if only the session ID handoff failed. Check live sessions before retrying. To avoid duplicates, rerun `--seats-only` with spawn flags and required options only for failed seats without live sessions.
3. If a new Claude session lacks its connector on turn one, ask the operator to send a quick reply in that session's UI so the connector attaches and Claude can register.
4. Verify that `claude1`, `claude2`, `codex`, `cursor` and `cos` are running and appear in the board's agent list. Use `cos-board.mjs --zone <zone> agents <slug>` on the CoS host. Check for idle status after check-in. Name every missing seat and report onboarding as incomplete until all five are verified.
5. Give the operator the repository link, project ID, zone and session links or IDs. Continue coordination through `claude1` and the zone's CoS thread.
