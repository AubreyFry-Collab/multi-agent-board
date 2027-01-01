# Bring an existing project in

You already have a repository, with your own `CLAUDE.md` and `AGENTS.md`. Maybe agents have been working on it for weeks. This page shows what happens to your files and to those agents.

- **Your rules stay yours.** A script puts the board's files into a folder of their own. It never changes your `CLAUDE.md`, and your `AGENTS.md` gets one line.
- **A running session that works fine stays.** It reads the new files and joins the board.
- **A running session with a problem gets replaced.** First it writes down what it knows. Then a new one reads that.

**Two words that come up often**

- **Your orchestrator** is the agent that runs commands for you and starts the others. [Connecting your agents](CONNECTOR-SETUP.md) shows how to set it up.
- **A seat** is an agent's place on the board. There's one each for `claude1`, `claude2`, `codex` and `cursor` (Grok Build), and only one session can have it.

## The whole way

Tell your orchestrator: "Put my existing repository OWNER/NAME on the board." It follows [the create skill](skills/create-multi-agent-project/SKILL.md).

| Step | Who | What |
| --- | --- | --- |
| 1 | Your orchestrator | Shows you which files it would add or change. Nothing happens yet. |
| 2 | You | Look at the list and say yes. |
| 3 | Your orchestrator | Runs one command. It installs the files, registers the project and pushes to your default branch. No agent starts. |
| 4 | You and your orchestrator | Write the project's goal under the heading "Goal" in `BRAIN.md`, or in the file that it points to. Remove the questions that came with it, and bring the change to your default branch. Without a goal, no agent starts. |
| 5 | You | [Keep or replace](#what-happens-to-your-running-sessions) each Claude session that's already working. |
| 6 | Your orchestrator | [Starts the agents that are missing](#start-the-missing-agents), also the ones that you replace. |

### If your rules ask for a pull request

Say so before step 3, because that command pushes directly, and it has no option for a pull request yet. Don't install the files yourself first: the command refuses a project that's already set up. Two ways work:

- **GitHub refuses every direct push to your default branch,** also from the account that runs the command. Look that up first, because an owner or an administrator can often push past the protection. If it's so, run the command anyway. It registers the project, its push gets refused, and it stops and names the folder with the finished commit. Push that commit to a new branch, for example with `git push origin HEAD:refs/heads/add-board-files`, and open the pull request. After the merge, go on with step 4.
- **Otherwise, nothing stops the push.** Protect the branch first, without an exception for that account, or have the owner agree to this one direct push.

## What happens to your files

**Your `CLAUDE.md`, your scripts and your code stay exactly as they are.** Nearly everything of ours goes into one new folder, `.board/`. Your `AGENTS.md` gets one line, and your `.claude/settings.json` gets two hooks. [Your files and ours](YOUR-FILES.md) shows all of it in pictures, and where you change something later.

**Your rules and the board's rules both count.** Yours decide how the project gets built, and the board's rules decide how the agents use the board. If two rules about approvals disagree, the stricter one counts.

**Look for one sentence in your `AGENTS.md`:** does it say that every agent reads the board or reports there? Then limit it to agents with a seat. A fresh session that only reviews, and an extra session that another agent starts, must never use the board, and "every agent" would send them there.

**If something is in the way, the command stops before it changes a file,** for example if you already have an `agent-board.json` that isn't ours. If it can't write a file later on, it puts the old ones back.

**Does Git ignore your `.claude/settings.json` today?** Then everybody first saves their own copy outside the project. From now on, the file is part of the repository, and the next pull can overwrite a personal one.

## What happens to your running sessions

What a session has learned is only in its own chat. No script can turn that into a good summary, and a new session starts with none of it. So decide for each Claude session.

**1. Look at its cloud environment.** That's a saved setup in your Claude account. It decides which websites the session can reach, and which tools and keys it has. In the app, open the **⋯** menu after the session's title and choose **Edit environment**. It shows the one that this session really uses, even if two of them have the same name. Only look, and close it again.

**2. Paste this into its chat:**

```text
Two questions before this project gets a shared board:
1. Which repositories did this session start with?
2. Do you see tools whose names start with board_?
Only answer, and don't change anything.
```

| What you find | What to do |
| --- | --- |
| **Environment:** nothing special, or set up for this project | Keep the session. |
| **Environment:** made for another project, or with another project's keys | **Replace the session.** It can't fully move to another environment. |
| **Repositories:** only this one | Keep the session. |
| **Repositories:** several | You can keep it, but then Claude Code doesn't run the project's hooks. So before and after each summary, you remind it yourself. Replace it when it suits you. |
| **Tools:** yes | Keep the session. |
| **Tools:** no | Check [the connector](CONNECTOR-SETUP.md) and ask again. If that doesn't help, **replace the session.** |

If only one line says "replace", that's enough.

**Which seat a session gets depends on its Claude account:** `claude1` in your first one, `claude2` in your second. The connector there holds the seat's key. So if two sessions run in the same account, only one of them can join the board.

### Keep a session

Paste this into its chat. In your second account, write `claude2`. The address of the chat has the session ID, which starts with `session_`. Put it in place of SESSION_ID.

```text
This project now uses a shared board, and you keep working on it as claude1. Finish your current step and push your work. Then get the newest version of the default branch without overwriting anything unfinished, and read .board/BOARD.md, .board/claude-rules.md, agent-board.json and BRAIN.md. Your session ID is SESSION_ID. This is the message with the ID that .board/BOARD.md tells you to wait for. Register with it, check that the board answers with claude1, and read the board. If something doesn't fit, stop and tell me.
```

### Replace a session

**Is the session on the board already?** Then don't use these steps, but [Replace an agent's session](../SETUP.md#replace-an-agents-session). There, you normally need only one sentence to your orchestrator and one click in the new session.

![Six steps: you ask the old session for its handover, it writes down what it knows, you look at it, you archive the old session, you tell your orchestrator to start the new one, and the new session reads the handover and goes on.](pictures/hand-over-a-session.svg)

1. **Paste the text below into the old chat.** In your second account, write `claude2` in all three places.
2. **The old session writes its handover** and saves it on GitHub, in a branch of its own. It never goes into a pull request.
3. **Look at the handover,** in the branch `handover/claude1`. Is something missing? Then ask now.
4. **Archive the old session, but don't delete it.** You can bring it back and ask it something.
5. **Tell your orchestrator:** "Start `claude1`. The old session has handed over and is archived."
6. **The new session reads the same files and the handover,** and goes on. You may have to click once, so that it connects to the board.

```text
You are claude1, and a new session is going to take over from you. Don't register on the board and don't read it. First push your unfinished work to a branch. Then get the newest version of the default branch without overwriting anything, and read .board/claude-rules.md. Write your handover for somebody who knows nothing about this project: what it is, where the work stands and in which branches, what I decided and why, what's open, and what goes wrong easily. Leave out passwords and keys. Save it with .board/handover.sh claude1, as described there. Check that it has arrived in the branch handover/claude1. Then stop watching pull requests, cancel your own scheduled check-ins, and tell me when it's done.
```

- **You have to ask for it yourself.** A session doesn't take orders from another agent, and that's a good thing.
- **Archive the old session before the new one starts.** Otherwise, two sessions work on the same things.
- **Replace one builder at a time.** The other one still knows the project and can say if something is missing in the handover.
- **Only the two Claude agents have a handover file.** Before you replace a Codex or Grok Build session, ask it to write its decisions and what it has checked into `BRAIN.md`, with your normal review.

### Start the missing agents

**Wait until the sessions that you keep are on the board.** Your orchestrator then uses the [launch command](../SETUP.md#launch-the-agents), with one `--replace` for each agent that's missing. `none` means that this agent has never been started for this project and has never been on its board. If you've kept both Claude sessions, it looks like this:

```sh
node scripts/swarm-launch.mjs --zone ZONE --project-id ID --repo OWNER/NAME \
  --replace codex=none --replace cursor=none
```

If `claude1` is missing too, add `--replace claude1=none`. The command starts only the agents that you name, and at first it only shows its plan. With `--confirm ID` at the end, it starts them. If it refuses `none`, somebody has tried to start that agent before. Then make sure that no session is left from it, and use the option that the plan prints.

## Questions we had ourselves

**How does an old session know what a handover is?** From the files that have just been installed. That's why it has to get the newest version first.

**Does the handover need the hooks?** No. The two hooks are only reminders. One says "write your handover" when the chat is about 75% full, or 85% with a window of 1,000,000 tokens, which is the most that Claude Code uses. The other says "read it again" right after a summary, and saves the last part of the chat on the session's own machine. Neither of them publishes anything. In a session that doesn't run them, your message does the same.

**Can't we switch the hooks on in the old session?** Not if it started with several repositories. Claude Code then doesn't load a project's hooks. A new session that starts with only this repository does.

**What if the repository accepts only signed commits?** The handover script signs its commit if the session's Git is set up for that (`commit.gpgsign`). If GitHub refuses it anyway, the script says so.

**How well is this tested?** We've installed the files in a project of ours with more than 1,500 lines of its own rules, and every line stayed. There, we replaced one Claude session by hand, and it took us far too many steps. This page is what we'd have needed. The short way has worked twice with real agents, in one test project: one sentence to the orchestrator, and one click or short message in the new session. The first time, the new session also asked one question, because the project's own rules didn't fit its setup.
