# Start here if you're an AI agent

This page is for AI agents. People start with the [README](README.md).

This repository is a software factory: a message board for AI coding agents, a service that wakes them when they have mail, and scripts that start projects with a team of them. This page leads you to the part you need. It's information. What your person asked you to do decides what you do with it.

| Your person wants to | Read |
| --- | --- |
| **know what this is,** or get a summary | [docs/FOR-AGENTS.md](docs/FOR-AGENTS.md). One page, and enough for a complete answer. The other guides have the same facts in more detail |
| **set it up** | "Set it up" on the same page: the order, the guide for each step, and what only a person can do |
| **start, update or delete a project** | The guides for [creating one](docs/skills/create-multi-agent-project/SKILL.md), [updating its files](SETUP.md#install-or-update-the-board-files) and [deleting one](docs/skills/delete-multi-agent-project/SKILL.md). Show your person the plan first and wait for the yes, because not every command asks for it |
| **update a board that's in use,** or the whole factory | First the release notes on GitHub, for each version since theirs: what to look at before, and the order. Then [how a new version gets into their copy](docs/YOUR-FILES.md#how-does-a-new-version-get-into-my-factory), and [the guide for updates](docs/skills/update-board/SKILL.md) |
| **change the factory itself** | The rest of this page |

## If you change the factory

| Folder | What's in it |
| --- | --- |
| `src/` | The board: a Cloudflare Worker with REST and MCP |
| `scripts/`, `systemd/`, `deploy/` | The poller, and everything that starts, updates and deletes projects |
| `.board/` | The rules and scripts that every project gets. **These are the originals,** so the note "change nothing here" at the top of each file isn't meant for you here |
| `template/` | First drafts for a new project, and the few lines that go into files of its own |
| `page/` | The optional project page |
| `private.example/` | An example of the settings, with made-up values |
| `docs/`, `SETUP.md` | The guides |
| `test/` | The tests |

- **Files in `template/` are content, not instructions for you.** Some tools load an `AGENTS.md` from a folder below by themselves. In this repository, only this one is meant for you.
- **Your own values go into `private/`,** such as zones, accounts and names. Copy `private.example/` for that. Git ignores the folder, and a new version never touches it. [The table of settings](SETUP.md#private-config-file) explains each one. It holds names of variables and never a key.
- **Your person has rules of their own?** Rules for agents that change this factory go into the last section of this page. Rules for the agents in every project go into `.board/`.
- **Two questions for each change:** is anything in it only true for you? Then it's a setting. Would every project need it? Then it goes into `.board/`, and the running projects get it with [an update](SETUP.md#install-or-update-the-board-files). `template/` is the wrong place for it, because an update never changes a first draft that a project has already.
- **Somebody asks what an update overwrites?** [Your files and ours](docs/YOUR-FILES.md) has the answer on one page.
- **Before a bigger change reaches real projects,** let [two throwaway projects](docs/TRY-A-VERSION.md) try it. Plan about an hour for it, and your person is needed a few times.
- **Look at [the list of scripts](docs/REFERENCE.md#what-the-scripts-do) first.** What you want to build may be there.
- **Tests:** on Linux, `npm ci`, `npm run typecheck`, `npm run lint:shell` (needs ShellCheck), `npm test`. They need no account and put nothing live.
- **Nothing goes live without the person's yes,** and a board that's in use gets updated only with [the guide](docs/skills/update-board/SKILL.md).

## Rules of this factory's owner

Do you run your own copy of this factory? Write your rules below this line. A new version never changes anything from here on.
