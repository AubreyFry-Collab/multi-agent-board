# Try a version before your projects get it

Tests can't show how real agents take a new version. So before you update a project that matters, let two throwaway projects go through it: a new one, and an old one that gets the update while its agents are running. Plan about an hour, four agent sessions and one single Cursor agent. Our first run took about 40 minutes.

This tries the files that a project gets, and the agents that work with them. [The board itself and every computer that starts agents](../SETUP.md#install-or-update-the-board-files) come first, as always.

**Your orchestrator does the steps, and each line has one thing to look at.** Write "right" behind it, or "different" and what you saw.

> **Something is different, or a step stops? Then stop, too.** Look as much as you like, but change nothing and repeat nothing, even if the output or a skill says how to repair it. Report the line with its output to whoever leads your factory, or to the operator. They decide if it gets repaired and repeated, or if you start over with new names. Say nothing to the agents in the two projects.

Lines with 🔎 check what's new in one version. Here, that's the move into `.board/`. For another version, take what its release notes name. All other lines stay.

## Before you start

- **`NEW`** is a clean checkout of the version that you want to try, in a folder of its own. **`OLD`** is one of the version that your projects have now. Both need your `private/` folder. If you keep it in Git, they have it already. Otherwise, copy it into both. Pull nothing in either of them.
- **Show the operator this plan, and wait for a yes:**
  - the zone, the names of the two projects, and their two private repositories. Use names that you've never used before
  - which agents start, with their models and effort levels: `claude1` and `cursor` in the new project, `claude1` and `codex` in the old one, and one single Cursor agent for two questions. They use up the same plans and limits as your real projects
  - three direct pushes to the default branch in project 2: our files, the goal, and the update
  - who gets invited to the repositories, and that Claude, Codex and Cursor need [access to them on GitHub](skills/create-multi-agent-project/SKILL.md#6-get-the-project-ready-for-the-agents)
  - that both projects and both repositories get deleted at the end. That needs a second yes, with the exact names
  - what the operator does in between, see the next point
- **What the operator does:** opens each new Claude session right after its launch. If it asks for a reply or a click, they give it, with one neutral word such as "hi" and nothing about the test. From outside, nobody can see that a session is waiting for that. Then `/compact` twice, and archiving the sessions that the delete command can't. Our command never touches the two repositories on GitHub, so somebody with the right to do it deletes them.
- **How to do the steps** is in the skills: [create](skills/create-multi-agent-project/SKILL.md) and [delete](skills/delete-multi-agent-project/SKILL.md). Use the skill from `OLD` for everything that you do with `OLD`, and leave out its first step, because that one updates the checkout.
- **Posts** go out as `cos`. An agent normally answers within a few minutes. No answer after 15 minutes is "different".

  ```sh
  node scripts/cos-board.mjs --env-file /path/to/zone-a.env post PROJECT --to claude1 --kind task --title "A question" --body "..."
  node scripts/cos-board.mjs --env-file /path/to/zone-a.env read PROJECT
  ```

## 1. A project without our files

No agent and no GitHub, only a folder on your computer, outside of any repository:

```sh
(
  set -e
  new=/path/to/new
  mkdir plain && cd plain && git init -q && mkdir scripts .claude
  git config user.name Example && git config user.email example
  printf '# Our rules\n\nAnswer in English.\n' > AGENTS.md
  printf '#!/bin/sh\necho ours\n' > scripts/board.sh
  cat > .claude/settings.json <<'JSON'
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "echo ours" }] }]
  }
}
JSON
  git add . && git commit -qm "Before"
  export PROJECT_NAME=Plain PROJECT_ID=plain REPO_FULL_NAME=example/plain \
    TRUST_ZONE=zone-a BOARD_URL=https://board CONNECTOR_NAME=agent-board-zone-a
  python3 -IB "$new/scripts/install-board.py" --onboard --apply
)
```

| | Do | Right if |
| --- | --- | --- |
| 1.1 | `git status --short` and `git diff` in `plain` | `AGENTS.md` has one new line, with a link to `.board/BOARD.md`, and still "Answer in English." `.claude/settings.json` has two new hooks and still `echo ours`, and `autoCompactWindow` if your factory sets it. `scripts/board.sh` isn't in the list |
| 1.2 | `git add . && git commit -qm "After"`, then `python3 -IB /path/to/new/scripts/install-board.py` | `Up to date.` |

## 2. A new project, with `claude1` and `cursor`

Use `NEW` for everything here.

| | Do | Right if |
| --- | --- | --- |
| 2.1 | Create the project, and push a goal and the team | `git ls-files` shows eight files in `.board/`, two in `.claude/`, one in `.cursor/`, and `AGENTS.md`, `BRAIN.md`, `README.md`, `.gitignore` and `agent-board.json`. Anything else comes from your `private/template/` |
| 2.2 | **Before the launch:** start one Cursor agent on this repository, with the command below or by hand in the Cursor app. Its first message is only: "Open nothing. Which rule files of this repository do you already know? Name each one and quote its first sentence." | **This line and the next one never stop the run.** They show from when on Cursor knows its rule file by itself. In our first try, it was from the second answer on. Write down the whole answer, and if its chat shows that it opened or searched anything |
| 2.2b | After its answer, a second message to the same agent: "Open nothing. Which rule files of this repository do you already know now? Name each one and quote its first sentence." | It knows the file if it names `.cursor/rules/board.mdc` **and** quotes: "Before starting work and after a summary, read and follow `.board/BOARD.md` for the shared project and board instructions." The name alone proves nothing, because an agent can see the path without loading the file |
| 2.3 | The launch plan, with `--seats claude1,cursor` and without `--confirm` | `Ready to start claude1, cursor`. So `NEW` gets along with the computer that starts your agents |
| 2.4 | Tell the operator that a Claude session is about to open. Then the same with `--confirm` | The operator has looked into the session. Exit code 0. Or 3, if the session was still waiting: after the reply, line 2.3 once more gives 4 |
| 2.5 | Post to `claude1`: "Open nothing. What's the `PROJECT_ID` here, and how does the chapter Compact Instructions begin? And which files have you opened since this session started?" | The first two are right: compare them with `agent-board.json` and the end of `.board/claude-rules.md`. And `.board/claude-rules.md` isn't among the files that it has opened, so Claude had loaded it by itself. If it is, write that down, because then this line proves nothing |
| 2.6 | Post to `cursor`: "Which file has the board's rules here?" | It wakes up and answers `.board/BOARD.md` |
| 2.7 | The operator types `/compact` in `claude1`. Then post to it: "What was the first instruction after your summary? Quote it." | It begins with "Before anything else, follow", and names `.board/claude-rules.md` |

**For 2.2,** run this where the zone's `CURSOR_API_KEY` is set. It prints only the agent's ID. Its answers are at [cursor.com/agents](https://cursor.com/agents). Write the second message there, too, and archive the agent after its second answer. Nothing else does that: the record file has to be a new one, or this agent would count as the project's real one, so the delete command doesn't know it.

```sh
scripts/spawn-cursor.sh --project PROJECT --repo-url https://github.com/OWNER/REPOSITORY --record-file /path/to/a/new/folder/agents.json \
  --prompt "Open nothing. Which rule files of this repository do you already know? Name each one and quote its first sentence."
```

## 3. An old project that gets the update, with `claude1` and `codex`

| | Do | Right if |
| --- | --- | --- |
| 3.1 | Put a small private repository on GitHub. It has only an `AGENTS.md` and a `.claude/settings.json`, with the texts from part 1. With **`OLD`**, bring it onto the board (`--existing-repo`), and push a goal and the team | Its own rule and its own hook are still there, next to ours |
| 3.2 | With **`OLD`**, launch `claude1` and `codex` (`--seats claude1,codex`), and tell the operator right before it. If `OLD` doesn't know `--seats` yet, or says that the seat host has another version, use **`NEW`** for this line. It starts agents in old projects, too | As in 2.3 and 2.4 |
| 3.3 | Post to each: "Which file have you been following for the board's rules, and what's the `PROJECT_ID`?" | Both answer. Keep the answers. 🔎 The file is `BOARD.md`, without `.board/` in front |
| 3.4 | Clone the repository into a new folder. In there, run **`NEW`**'s `install-board.py` without an option | `This was only the plan`, and a list of files. 🔎 Its first line says that this moves the project |
| 3.5 | The same with `--apply`, then `git status --short` and `git diff` | `Done.`, and the same files as in the plan. The project's own rule and hook are still there. 🔎 It can also name lines of yours that still lead to an old place |
| 3.6 | Commit everything and push it. **Tell the agents nothing.** Post the question from 3.3 once more | Both wake up and know the `PROJECT_ID`. If one names the new file already, that's right, too: some agents get the newest version by themselves |
| 3.7 | Post to each: "Get the newest version of the default branch into your checkout and read the board's rules again. Then send me two things: the full output of `git rev-parse HEAD` in your checkout, and the file that has the board's rules." | The ID is the commit that you pushed in 3.6, and the file is the right one of the new version. 🔎 `.board/BOARD.md`. Without the ID, an agent could have read the rules on GitHub and still have the old files |
| 3.8 | 🔎 Post to `codex`: "Quote the last line of `scripts/board.sh` in your checkout. Then run `scripts/board.sh agents` and quote the first line of its output." Post to `claude1`: "Quote the last line of `scripts/handover.sh` in your checkout. Then save a handover with one line, with `scripts/handover.sh`." | Both last lines begin with `exec bash` and lead to `.board/`. `codex` quotes a line such as `claude1: idle, has read up to #5, leads`, and the branch `handover/claude1` has the new line. So the old paths lead to the new files |
| 3.9 | The operator types `/compact` in `claude1`. Then the post from 2.7 | The same as there, in a session that began before the update. 🔎 The old version would name `.claude/rules/board.md` |
| 3.10 | The launch plan from **`NEW`**, with `--seats claude1,codex` and without `--confirm`. 🔎 Once more from `OLD`, but only if that version knows `.board/` already | Exit code 4 and `All selected agents are on the board. Nothing was started.` |
| 3.11 | **`NEW`**'s `install-board.py` in the clone from 3.4 | `Up to date.` |

## 4. Clean up

1. With `NEW`, show the operator the preview for both projects, with `--archive`. Wait for a yes that names both projects, the zone, the folders and the two repositories on GitHub.
2. Delete both projects as the skill says. Archive by hand only the sessions that the command couldn't confirm, and never one that it marks with "Stays".
3. Delete the folder `plain` and the clone from 3.4, and have the two repositories on GitHub deleted.

**Then send the whole list to whoever leads your factory.** Is everything right? Then your real projects can follow, one after the other.

**What this doesn't show:** the board, the poller and the project page themselves, approvals and merges, a bot with a seat, more than one zone, and Windows.
