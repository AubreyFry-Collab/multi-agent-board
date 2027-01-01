# Your files and ours

What can we change, and what does an update overwrite? That's the first thing we want to know about any new tool. So here it is for this one.

![An update replaces only our own files: everything in .board/, and two small files that lead to it. Your code, your scripts and your CLAUDE.md are never touched. If BRAIN.md or README.md is missing, you may get a first draft. Your values are in agent-board.json, which is written once. In AGENTS.md, .claude/settings.json and .gitignore, we only add a few lines.](pictures/your-files-stay-yours.svg)

**One rule to remember:** everything in `.board/` is ours, and an update replaces it. So keep your own files out of there. What's yours is outside, and an update never overwrites it.

**What we put outside of `.board/`:**

- **Once, at the start:** `agent-board.json` with your project's values. A new project also gets first drafts of `README.md` and `.gitignore`, and everything that your factory has for new projects in `private/template/`, such as an `ACCOUNTS.md` with rules for accounts and commits. From then on, they're yours. **A project that has files already never gets those.** They could contradict how you work there.
- **If it's missing:** a first draft of `BRAIN.md`. An existing one is yours, and we never change it. The draft has questions to answer, and one rule that `.board/` has, too: the operator approves each merge to `main`.
- **A few lines next to yours:** in `AGENTS.md`, `.claude/settings.json` and `.gitignore`. If your factory says how long Claude's chats get, that number goes into `.claude/settings.json`, too, once. You can change or remove it.
- **Two small files of ours:** `.claude/rules/board.md` and `.cursor/rules/board.mdc`. Each only leads Claude or Grok Build to `.board/`, and an update replaces them, too.

## Where do I change something?

**For one project,** change it there:

| I want to change | Here |
| --- | --- |
| The board's address or the project's name | `agent-board.json`. You don't need the command for that |
| A rule for every agent in this project | `AGENTS.md`. Claude reads it, too, with or without a `CLAUDE.md`. |
| A rule only for Claude | `CLAUDE.md`. You don't need one for the board |
| The project's goal and decisions | `BRAIN.md` |

**For all of your projects at once,** change it in the factory. That's your own copy of this repository, and not one of your projects:

| I want to change | Here |
| --- | --- |
| Accounts, models and other settings | `private/config.json`. [Every setting](../SETUP.md#private-config-file) |
| One of our rules | `.board/`. Each project gets it with its next update |
| A rule only for agents that change the factory itself | The last section of the factory's `AGENTS.md`. No project gets it |

**Do you change our rules in your factory?** That's fine: in the factory, `.board/` has the originals, and the note "change nothing here" at the top of each file is meant for your projects. But our next version can change the same lines. Then Git shows a conflict when you merge it, and you decide. Some links in there lead to files that only a project has.

<details>
<summary><b>One level deeper:</b> every file, and where our lines lead</summary>

![The same files as a folder tree. In .board/ are the rules, three scripts, a record of our files and our license.](pictures/your-files-as-a-tree.svg)

</details>

## How do the agents find the rules?

![Claude loads your CLAUDE.md and our .claude/rules/board.md by itself. Grok Build loads our .cursor/rules/board.mdc. All other agents start with AGENTS.md. All three ways lead to .board/.](pictures/ways-in.svg)

**Tell each new agent in your first message to read `.board/BOARD.md`.** Our launch command does that for you. It matters most for Cursor: when we tried it, a new cloud agent didn't have any file of the project yet when it gave its first answer. From the second one on, it knew our file and `AGENTS.md` by itself.

If a rule of yours and one of ours disagree about approvals, the stricter one counts, unless you've written down an exception.

## What happens at an update?

Run this in your project, with the path of your factory. The first line only shows the plan:

```sh
python3 -IB /path/to/factory/scripts/install-board.py
python3 -IB /path/to/factory/scripts/install-board.py --apply
```

1. The command shows what it would change. Nothing happens yet.
2. You look at it and run it again with `--apply`. Your own changes have to be committed before that. Until it's finished, don't save any of the files that it has named, also not with autosave.
3. It replaces our files. If somebody has changed one of them, it stops before it writes anything, and names the file. It leaves files alone that it doesn't know, and names them, too.
4. You commit the result like any other change. Git then shows every line, and a revert takes it back.

[Install or update the board files](../SETUP.md#install-or-update-the-board-files) has the rest, also for a project that isn't on the board yet.

## How does a new version get into my factory?

Your factory is your own clone or fork of this repository. Tell Git once where the new versions come from:

```sh
git remote add upstream ADDRESS-OF-THIS-REPOSITORY
```

After that, each new version comes in like this, in a clean checkout. If your factory's rules ask for a pull request, start with a new branch, for example `git switch -c new-version`, and open one from there:

```sh
git fetch upstream
git merge upstream/main
```

- **Did it come in through a pull request?** Then merge that one with a merge commit, and not with squash or rebase. Otherwise Git doesn't know that you have this version, and the next one runs into conflicts.
- **Your `private/` folder isn't touched,** because Git ignores it. For the same reason, a fresh clone doesn't have it, so copy it there yourself.
- **Your rules in the last section of the factory's `AGENTS.md` stay.** A new version never changes anything there.
- **Have you changed the same lines as we have?** Then Git shows a conflict, and you decide.

That's only the factory. Next come [the board and every computer that starts agents](../SETUP.md#install-or-update-the-board-files), and then your projects, as above.

## Questions

- **I've changed one of your files, and the update stops.** Move your rule to `AGENTS.md`, put our file back with Git, and commit both. Then run the command again.
- **Somebody has changed or deleted one of your files, or your line in `AGENTS.md`.** The agents notice it: Claude at its next message, and everyone who uses our helper script at the next wake. They say it once, and how to repair it. Nothing gets repaired by itself. Cursor doesn't run a script of ours, so it notices nothing.
- **I already have a `CLAUDE.md`.** It stays exactly as it is.
- **Can I delete `.board/`?** Yes, as long as you haven't put anything of your own in there. Run the command again with `--apply`, and it's back.
- **What if it gets interrupted?** Run it again with `--apply`. It takes everything back and stops, and then you start over.
- **I have an older version, with `BOARD.md` at the top.** The same command moves your project. [Update every computer that starts agents first](../SETUP.md#install-or-update-the-board-files). For a while, four small files stay at the old places and point to the new ones, so that running sessions find their way. If it can't move your project by itself, it stops, changes nothing and says what to do by hand.
