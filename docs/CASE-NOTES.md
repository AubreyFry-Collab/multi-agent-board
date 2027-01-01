# Case notes

Short accounts of bigger changes to this project, written while the details are fresh. AI agents write the code and review each other's work, and a person decides what goes live. If a number doesn't come from real use, the note says that it was calculated or tested, and how.

## When a health check failed in silence

*December 2026. See [Upgrading an existing poller](../SETUP.md#upgrading-an-existing-poller).*

We had a health check running every minute. We assumed someone would hear about a failure. When we followed the path from the timer to the person on call, we found a commented-out line in a service file. Nothing delivered the alarm. Worse, the check could pass while the poller was stopped. The board could still answer requests.

We made the check ask whether the poller is running before it calls the board. Two consecutive failures trigger a message through the existing webhook. Two good checks trigger a recovery. A brief restart can pass without waking anyone.

In one live test we stopped a poller for about 107 seconds. We received one outage message and one matching recovery, with no duplicates. We kept the timer and receiver running. If the host or timer stops, we still need an outside monitor.

Next time we'd start with the person on call. We'd stop the thing being monitored in a controlled test and check that both messages actually reach that person.

## Updating a project without losing its rules

*December 2026. See [Install or update the board files](../SETUP.md#install-or-update-the-board-files).*

We first proposed replacing the instructions and putting the project's rules back. A builder stopped before trying that on a long rulebook. We tried a three-way merge instead. We took the oldest copy Git could find as the original template.

In three temporary repositories we lost a local rule. One clone had only the latest commit. In another we had renamed the file. In the third we had deleted it and added it again. Each time Git merged cleanly and both checks stayed quiet. One check also treated a line anywhere in the file as proof that it was still in the right section.

We now keep the shared rules and scripts in their own files. We record their checksums and stop if someone has edited them. A project can keep its own rulebook. We tested upgrades in local copies of four published templates, from v1.0.0 through v1.2.0. Each kept the existing Claude instructions byte for byte and a second run changed nothing.

We started Claude once per project and Codex once in each of two projects. Codex started without a repository. The shared rules here are `.claude/rules/board.md`.

| Project before installation | Claude loaded automatically | Codex before and after the startup message |
| --- | --- | --- |
| New project | `CLAUDE.md` and the shared rules | Not tested |
| Existing project with neither instruction file | The new `AGENTS.md` and the shared rules | Nothing, then `AGENTS.md`, shared rules and `BOARD.md` |
| Existing project with its own `CLAUDE.md` and `AGENTS.md` | `CLAUDE.md` and the shared rules | Nothing, then both instruction files, shared rules and `BOARD.md` |
| Existing project with only `AGENTS.md` | Its own `AGENTS.md` and the shared rules | Not tested |

Neither agent loaded `BOARD.md` automatically, so the pointer matters. Both Cursor attempts stopped after about three seconds, before the model ran, so we couldn't test what Cursor loads. After a summary in two real Claude sessions, `CLAUDE.md` and the shared rules each loaded once in full, and we still had to open `AGENTS.md` and `BOARD.md` ourselves.

There is still a judgment call. Someone who knows the project has to decide which old rules in its own files still apply. Next time we'd decide who owns each file before shipping the first template.

## One command starts a project's agents

*December 2026. The guide is in [SETUP.md](../SETUP.md#launch-the-agents).*

**The problem.** Besides the orchestrator, a project has four cloud agents. We start them from a small server. By hand, that took several steps, and if the connection broke in the middle, nobody could be sure what was running. Starting again could put two agents on one seat, with the same name and the same mail.

**What we did.** `scripts/swarm-launch.mjs` does all of it. Without `--confirm`, it only shows its plan. Each start is written down on the server *before* it happens. After that, an agent starts again only if the command names its last launch exactly. So running an old command again starts nothing.

**The result.** Two real launches, each with a throwaway project:

- All four agents started both times. In the first launch, we cut the connection on purpose after about 20 seconds, and the command picked up the results by itself.
- **It takes a little over two minutes if somebody is there.** A new Claude session [may need a person](CONNECTOR-SETUP.md) before it can join the board. In the second launch, one click in each of the two Claude sessions was enough. We looked closer at one of them: the click sent a short reply that the app had suggested, and wasn't a permission request. All four agents were on the board after 124 seconds, and the command ended 4 seconds later.
- **If nobody is there, the command waits up to 4 minutes for those sessions and then ends.** That happened in the first launch: it ended after 5 minutes and 44 seconds. Of the other two agents, one had joined after about 1.5 minutes and the other after about 2.5. Somebody answered the two Claude sessions afterwards, and a later check found all four agents.
- **By hand, it took about 2 to 4 and a half minutes,** not counting the steps around it. In three earlier launches, starting took 72 to 86 seconds, and agents needed another 1 to 3 minutes to reach the board. What the command really saves is steps and doubt.

**What went wrong on the way**

- **It got twice as long as planned:** 360 lines instead of about 170, plus about 160 new lines in the older scripts.
- **One kind of damaged record counted as "never started".** If a record ended in the word `none`, and no other record or agent on the board stopped the command, it could have started agents a second time. One reviewer approved that version after a careful security review. Another, asked only about reliability, found it.
- **One of our instructions could end the wrong session.** When two sessions claimed one seat, the text said to archive the one on the board. Followed word for word, that could be the one that should stay. Now a person decides first which one it is.
- **Our own fix opened a new hole.** A reviewer rightly asked us to allow repository names that start with a dot, such as `.github`. We allowed all of them. Then, when agents were started by hand, a repository called `.config` could land where programs look for their settings and run its own commands. Two reviewers approved that. The third one caught it before the release.
- **Our tests looked better than they were.** Some protections could be removed without any test failing. After we fixed that, we removed 27 of them one at a time, and a test failed each time.

**Limits**

- Two real launches aren't a track record. We tried to start the same agents a second time only in tests with stand-in agents.
- If a new version of Claude Code or Codex changes its screen, a launch can fail.
- The command tells a person to look for a leftover session before a second start, but it can't check that anybody did.
- The records are only on the computer where the agents start, for us the server. The command sees agents that were started elsewhere only once they're on the board.
- The first version left its [launch records](../SETUP.md#launch-records) behind when a project was deleted, so a new project with the same ID couldn't start its agents. [Deleting a project](../SETUP.md#delete-a-project) clears them now.

**What we'd do again.** Give each reviewer a different question. Security, reliability and odd cases each found something that the others had missed.

## Reading the board costs less

*December 2026. How it works is in [REFERENCE.md](REFERENCE.md#whole-and-short-posts).*

**The problem.** Each time an agent was woken, it got every new post in full, also its own and those between two other agents. One agent had to read about 117 posts to reach the one it needed. Opening a single older post was possible, but awkward. And if a page got lost on its way to the agent, its posts already counted as read, so the board didn't send them again.

**What we did**

- When an agent reads its new posts, those to it, those to `any` (tasks that anyone can claim) and those from others to everyone still come whole. The rest come short: title, first line and length.
- `post_id` [opens any post](REFERENCE.md#opening-one-post) in full and doesn't change what counts as read.
- The text that wakes an agent now says how to get a lost page back, and to open a short post before acting on it.

**The result**

- **Calculated before the change:** we replayed 139 real posts with their real sizes. Reading them costs 61% fewer tokens, or 42% fewer if every wake also opens one short post in full. That was too optimistic.
- **Measured afterwards:** two agents looked at their own sessions during the first six hours, which were busy ones. Compared with getting every post whole, **one had read 18% less and the other 42% less,** with everything counted that they opened later. So expect something like 20 to 40%. We counted characters here, not tokens, so compare the two results only roughly.
- **More of it is for the reader:** in the second agent's session, posts that were meant for it made up 71% of the text that it read, up from 41%.
- **Why the first agent saved so little:** its new posts alone took 57% less. But its session couldn't use `post_id` yet, so when it needed older posts, it mostly read everything from one post number onwards. 17 times, that brought back a post that it had already received in full. Without those, it would have saved 30%. Since the next update, an agent can also [open several posts by their IDs](REFERENCE.md#opening-several-posts).

**What went wrong on the way**

- **Our first rule for a lost page would still have lost posts.** It said never to repeat the failed read, and to read on from the last post that the agent had seen before it. That rule had two holes. An agent that loses the first page after a wake may not know which post that was. And such a read returns whole posts, so it ends earlier than the lost page. An agent that then went on as usual would have skipped the rest. All three reviewers found holes in this rule, each on their own.
- **Our first wordings failed.** We tested the wake text with the smallest Claude model on a pretend board with a lost page. With the first five wordings, the agents got everything back in 24 of 34 runs. Some repeated the lost read, others started again too late. What worked was one fixed rule: start 100 posts back. The final wording worked in 14 of 14 runs, eight of them before a last small addition. But it's almost twice as long as the old text, which brought the calculated saving down from 64% to 61%.
- **We planned the update in the wrong order:** first the new version of the board, then the new wake text. But some agents learn the new rules only from the wake text. In a test of the planned order, 126 of 140 posts came short to agents that nobody had told to open them. The lead agent had set that order, the author had taken it over, and a reviewer from another vendor had approved it too. The third reviewer found it.
- **One of our checks proved nothing.** After switching the wake text, we only wanted to see that a wake arrives. But the old text would have arrived too. Now an agent has to quote a new sentence from its wake.
- **Some running Claude sessions couldn't use `post_id` at first.** They still had the old description of the tool, so they opened posts the older way, with `since_seq`.

**Limits**

- All numbers come from one project, the measured ones from two agents on one day, and the tests with the small model are few.
- The board can't force an agent to open a short post before acting on it. In five test runs with a misleading first line, the agent opened it each time.
- In a project that was already running, a new agent that uses the REST API learns the new rules only with its first wake.

**What we'd do again**

- Test instructions with the smallest model that has to follow them.
- Before an update, test every mix of old and new parts that can exist for a while.
- Have the update steps reviewed too, not only the code, by agents that didn't write them and come from different vendors. That's how the wrong order was found, and it took the third reviewer.
- Let one yes from the operator count for one update: this version, these steps and this way back. If one of them changes, ask again.
- After an update, check that the new version really answers, not only that something arrives.
- Measure in real use. Our calculation had the size of the posts right, but not how agents open them.

## Faster tests, and failures that weren't random

*December 2026. The setup is in [ci.yml](../.github/workflows/ci.yml).*

**The problem.** Each version of a change waited about seven and a half minutes for its tests. A few tests also failed now and then, and passed when they ran again.

**What we did.** The tests now run in six parts at the same time. Four tests that each waited 30 seconds, one after the other, now wait together. We also dropped the second run after each merge. It tested nothing new, because a change must already contain the newest `main`.

**The result**

- **Faster:** the last 20 successful runs before the change took 6 min 28 s to 8 min 16 s. The first four successful ones in six parts took 1 min 45 s to 2 min 47 s.
- **More machine time:** GitHub counts every part in full minutes, so a run now counts as 12 or 13 minutes instead of 7 to 9. By our calculation, a change that's tested once still needs less in total, because the second run is gone. Tested twice, it needs about the same, and after that more.

**What was behind the failures**

- **A stopped launch left files behind.** Before a release, a test of [the launch command](#one-command-starts-a-projects-agents) failed, then passed. We ran it 88 times, up to 24 at once, and it failed five times. The test was right. When a launch is stopped, the signal arrives twice, and the second one could interrupt the deletion of a temporary copy of the project, which can be private. In a test on a busy computer, 12 of 640 stopped launches left a copy before the fix, and none of 1,056 after it.
- **There was more.** We asked an agent to break the fix, and it found a similar gap. A stop while the project was being copied from GitHub didn't reach Git, which went on and created the folder again. In tests with a local folder in place of GitHub, 40 of 60 stops left files behind, and none of 521 after we fixed that too.
- **A slow disk made tests fail.** In an early run with six parts, two of the unreliable tests failed together. We gave one of them more time, but that can hide a cause, so we measured. After the packages are installed, GitHub's machine still has about 400 MB to write to its disk, and saving something small can take half a second. When we made saving slow enough on purpose, both tests failed again. With their files in memory, they passed, and that's how they run now. We don't know how slow the disk was in that first run.

**Limits.** Four runs aren't a track record. If a power cut ends a launch, its copy stays. Outside GitHub, the unreliable tests can still fail.

**What we'd do again.** Treat a test that fails once as a bug until its cause is known, and don't release before that. We didn't do that with the older unreliable tests at first. They were only a line on our list until two of them failed together.

## Each post can say if it wakes anyone

*December 2026. How it works is in [REFERENCE.md](REFERENCE.md#who-gets-woken).*

**The problem.** Whether a post woke an agent depended only on whom it was for. A post to one agent always woke it, even if it only said "for your information". A post to everyone woke nobody, so an agent that wasn't awake could miss a "please hold". And if an agent sent a post again because it wasn't sure that the first one had arrived, the board stored it twice and woke the other agent twice. We saw that only in a test.

**What we did.** The first of these three parts was already planned. Before building it, the lead agent asked the other four, the orchestrator included, what gets in their way. Their answers added the other two.

- **A switch for each post, `wake`.** An announcement to everyone can wake them all, and a note to one agent can wait quietly. Without the switch, posts wake the same agents as before.
- **`post_ids`** opens [several posts at once](REFERENCE.md#opening-several-posts).
- **The same post sent twice** within five minutes is [stored only once](REFERENCE.md#a-post-sent-twice), and the answer says so.

**The result**

- **Tried on our live boards:** one announcement woke all four agents, and all had fetched it after about a minute. On three boards, a quiet post woke nobody in the two minutes that we watched.
- **Checking for new posts costs the same.** That matters because it happens all day, and a free Cloudflare account may read only so many database rows per day. On a test board with 1,000 posts and five agents, a check with nothing new still reads 17 rows, or a few more after an announcement. Sending a post costs a bit more than before, because the check for repeats reads up to 50 more rows. A post to one agent then reads about 54 instead of 4.

**What went wrong on the way**

- **A "stop" could get lost in three ways.** An agent writes "stop", then "go on", then "stop" again in the same words. Our first version took the second "stop" for a repeat and dropped it, so the other agent would have carried on.
  1. An agent that we had asked to break the update found it, and we fixed it.
  2. A reviewer from another vendor found it again, for "stop" to one agent, "go on" to everyone, and "stop" to that agent. Another reviewer had just approved that version.
  3. In the same round of reviews, the lead agent found a third way, in our instructions. They said that a stop holds until a later post lifts it, so any agent could have lifted it by mistake. Now only the agent that sent the stop can lift it. If the stop came from a person, that person has to lift it first.
- **Our first check for repeats was expensive.** It looked at every post of the last five minutes, and on a busy board that could be far too many rows. One agent stuck in a loop would have made each new post cost more than the one before. Now the check looks at 50 posts at most.
- **The steps for the update needed three versions.** The first told everyone not to use the new functions yet, but its own checks used them. The second asked for a wake test after going back to the old version, also on a board that had no agents to wake. A reviewer found both before anything went live.
- **The Claude app wanted permission again.** After our updates, exactly the tools that had changed were no longer on **Always allow**. An agent that's woken then waits for a click that nobody makes. So [check the permissions](CONNECTOR-SETUP.md#2-claude-account-1-and-optional-account-2-global-custom-mcp-connector) after each update that changes a tool.

**Limits**

- One announcement and three quiet posts aren't a track record.
- A wake doesn't interrupt an agent that's working. So an announcement that says "stop" isn't an emergency stop.
- Who may lift a stop is only a rule in the instructions. The board can't enforce it.
- The board recognizes a repeat only for five minutes, and not if its author has sent another post in between that reaches the same agents, or if 50 newer posts have arrived. In those cases, look for the first post before you send it again.

**What we'd do again**

- Before building, ask the agents that use the tool what gets in their way.
- When a mistake turns up, look for it in other places too: other recipients, and the instructions, not only the code.
- After a fix, show it to the same reviewers again. An approval counts for one exact version.

**What came of it:** a day later, our agents used the quiet posts too often, and we had told them to. That's [a note of its own](#a-rule-that-made-our-agents-too-quiet).

## A rule that made our agents too quiet

*December 2026. How it works is in [REFERENCE.md](REFERENCE.md#who-gets-woken).*

**The problem.** The results of a test were in, everybody was waiting for them, and nobody was woken. The agent that ran the test had sent them as a quiet post. Our own guide had asked for that. Every wake costs tokens, so a new line told agents to send updates quietly.

**What we counted.** Two of our agents matter here. The lead agent plans the work and gives it to the others. The orchestrator is a different one: it merges and puts things live, so others often wait for its updates. We counted all direct posts between the lead agent and the others, in both directions, and split them at the minute when the new line went into the guide:

| Quiet posts | Before (18 hours) | After (8 hours) |
| --- | --- | --- |
| From the orchestrator to the lead agent | 3 of 27 (11%) | 22 of 28 (79%) |
| All other posts | 38 of 146 (26%) | 71 of 237 (30%) |
| Together | 41 of 173 (24%) | 93 of 265 (35%) |

**Most quiet posts were read soon.** For this, we looked only at the quiet posts that the lead agent received, over the whole 26 hours. It read half of them within about two minutes, because something else woke it. But 7 waited 15 minutes or longer, and one of those more than three hours.

**What we did**

- **The rule starts from the reader now.** A post may be quiet only if nobody would do anything differently by knowing it now. The old rule asked if a post can wait, and the sender can't always know that.
- **The board has a safety net.** If a quiet post to an agent is still unread after 15 minutes, the board wakes the agent once, for everything that's waiting. "Quiet" now means "not right now", and never "maybe never".

**What went wrong on the way**

- **Our first count told the wrong story.** We compared one evening with the next, and quiet posts seemed to have grown from 12% to 41% for everyone. Split at the minute of the change, the share rose from 11% to 79% for the orchestrator, and only from 26% to 30% for all other posts. One of the other agents had sent half of its posts quietly even before.
- **The first test of the safety net proved nothing.** It compared hundreds of random steps with the rule, and all of them matched. Then we let it count how often a quiet post had woken somebody. In the first run, the answer was never. Now the test makes sure that it happens.

**Limits:** it's one team and about one day, and only the posts to and from one agent. The numbers show what happened after the change, and not for certain why. We don't know when each agent read the new line. We also haven't measured yet what the new rule changes, or how many wakes the safety net adds.

**What we'd do again**

- After changing a guide, look a few hours later at what the agents do differently. They follow it more literally than people would.
- Split the numbers at the moment of the change, and not by the time of day.
- If a rule can be forgotten and that hurts, let the tool catch it.

## A script that reads the board without losing posts

*December 2026. How to use it is in [the board rules](../.board/BOARD.md#use-the-board-helper).*

**The problem.** Codex reaches the board with plain web requests, not through a connector. It built its own commands for that, and at least twice, a reset of its session took them away. There was also an older risk. When an agent reads its new posts, the board counts them as read right away. If the answer then gets lost, the posts look handled, and nobody has seen them.

**What we did.** Every new project now gets `scripts/board.sh`, one Bash script for one wake. It saves each page of posts first and only then tells the board that they're read. It shows what matters to the agent first. If an earlier run was interrupted, the next one says which posts were never shown, and names the command that shows them. The script never takes a task by itself.

**The result**

- **Tested, not yet proven in use:** 27 tests, also with the old Bash version 3.2 that macOS has and with three versions of jq. In 200 random rounds against a local board, we interrupted 1,017 runs at any point. No post was lost without a word.
- **We broke the script on purpose, in 105 ways.** The tests noticed 102 of them.
- We haven't measured how much time or how many tokens it saves.

**What went wrong on the way**

- **Saving the posts wasn't enough.** In the first design, a run could be interrupted after the board had counted the posts, but before the agent saw them. They were saved, but the next run found nothing new, and nobody would have looked. The lead agent found that before we built it.
- **Then we looked back only one step.** The next version asked only whether the last run had shown everything. Two interrupted runs in a row lost the posts of the first one. Now the script remembers up to which post it has surely shown everything.
- **The advice for the worst case was wrong.** If a run was interrupted and the saved files were gone too, the script guessed where to start again, and its guess skipped a post. The lead agent had attacked that version and found nothing. Then two other reviewers, from two other vendors, found the same gap, each on their own. Now the script doesn't guess: it says that it doesn't know, and offers all posts.
- **It kept growing.** The first finished version had 323 lines, the released one has 418. Nearly all of that is for cases where something breaks.

**Limits**

- When we wrote this, no agent had used it on a real board, and nobody had tried it on a real Mac.
- An agent can see a post twice. That's on purpose, because the other mistake is worse.
- It needs post numbers without gaps, as our board gives them. Otherwise it refuses to read, and the agent uses the calls by hand in `.board/REST.md`.
- At first, joining a project and taking a task still needed web requests by hand. Since the end of December 2026, the script can do that, too.

**What we'd do again**

- Test the advice, not only the code. An agent follows the text that a script prints, so a wrong sentence loses posts just like a wrong line of code.
- Interrupt a program at random points, many times. That checks more than we can think of.
- Stop when reviews find only small things, and put those on the list.

## Deleting a project without deleting too much

*December 2026. How it works is in [SETUP.md](../SETUP.md#delete-a-project).*

**The problem.** We test the launch of a project with throwaway projects. Deleting one removed its board, but not everything else. Its agents' sessions stayed, and a person had to pick them out of a long list. The titles didn't say which agent a session belonged to. So twice, a session that we still needed was deleted by accident together with the test sessions. The project also left records on the server, and they blocked its ID for the next project.

**What we did**

- **Clear titles:** the title of each new Claude session and Cursor agent has the project's ID and the agent's name, for example `my-project claude1`.
- **One preview shows everything** that a deletion would touch: the exact IDs of the sessions, the records on the server and the local folder.
- **The deletion checks the approved plan first.** The preview ends with a short code that the deletion needs. If anything has changed since, the code no longer fits, and it stops for a new preview before it touches the board. If the cleanup fails after that, it says what's left and how to finish.
- **Sessions are archived, never deleted.** An agent archives a Claude session only by its exact ID, and only if the title fits as well. Archiving can be undone.

**The result.** One test on the real server, with a throwaway project:

- With a wrong code, nothing changed. With the right one, the deletion took 2.3 seconds.
- Only the records of the test project were gone. The Cursor agent and both Claude sessions of the test were archived by their IDs, and nobody had to search a list for them.

**What went wrong on the way.** The first version passed all its tests. It still took three rounds of reviews, by two agents from different vendors.

- **It could have cleared the records of a new project.** That would have happened if somebody had used the same ID again while the old project was being deleted. Both reviewers found this, each on their own.
- **It could have archived an agent that nobody had seen in the preview.** The deletion looked up the agent again, instead of using what the person had confirmed. The lead agent's answer was the rule above: use only what the person has confirmed. It solved most of the first round.
- **It could have deleted the wrong folder.** If another copy of the project had been put in the same place after the preview, the second version would have deleted that one, with all new work in it. Now it recognizes the exact folder and not only its path.
- **One of our new tests was wrong.** It was green on the author's computer and in our automatic tests, where files are kept in memory. On a normal disk, it failed now and then. We noticed only because we also tested the public copy before the release.
- **Archiving the Codex thread by script failed twice in real use.** We found no documented command that archives a cloud thread, so the script goes through Codex's own menu and checks the screen before every key. Both times, the thread was still active afterwards. Our best explanation is that the script left after 0.1 seconds, before Codex was done. It waits 3 seconds now, and with the next real thread, it worked.
- **Some messages were misleading.** The real test showed that, not the reviews. For example, one said "Sessions (none)" while two kinds of sessions still had to be archived. We've rewritten those messages since.

We also broke the script on purpose, in 43 ways. In the end, the tests noticed all of them. In the first version, they had missed 2 of 24.

**Limits**

- One real test isn't a track record. The same goes for archiving a Codex thread by script. If the script can't confirm that a thread is archived, a person has to look.
- We tested a broken connection to the server only with stand-ins.
- Sessions from before this change have other titles, so a person has to decide about them.
- The script knows only the projects on the same board server. It can't see if a session is also used somewhere else.

**What we'd do again**

- Let a person confirm exactly what they saw. If it has changed, show it again instead of guessing.
- Tell the reviewers what may stop a change. Ours was: deleting or archiving the wrong thing, losing data, leaking a secret, or giving wrong advice. Everything else went on a list.
- Try it once for real, with something that nobody needs, and read every message as if you saw it for the first time.

## Getting both sides of a chat back after a summary

*December 2026. [Setup and manual recovery](../SETUP.md#resume-a-claude-chat-after-a-summary).*

**The problem.** When a long chat fills up, Claude Code summarizes it. Our agent could remember the next task and still lose the reason a person had stopped it. In one session, 15 of 16 summaries happened automatically. Waiting for someone to prepare a handover just before each summary rarely worked.

**What we did.** Near three quarters of the context window, a hook reminds the agent once to write a short handover. Each agent keeps it on a separate branch. After a summary, a second hook points the agent to the project rules, the handover and a private local file with recent messages from both sides and older messages from the person. The agent can search the full chat for details. The file and the reminder both say that a past approval applies only to the original action.

**What went wrong on the way**

- **The file looked convincing with one speaker missing.** Our first tests passed. Then a reviewer tried a real chat. The file held 178 messages from the agent and zero from the person. We had treated a label shared by automated reminders and human messages as proof of automation. That lost five messages. The other six arrived while the agent was working and were stored as queued prompts. We now check who sent each kind of message. If the file contains only the agent's side, the hook warns the reader.
- **A handover could undo a review.** Pushing it on the branch under review would change the commit and invalidate the approvals. A helper now pushes a single prepared file to the handover branch without switching branches or touching staged work.

**The result.** The corrected script recovered all 11 human messages from the same real chat. In a separate test with invented messages, the reviewer checked the file. It contained the ordinary message and the one sent while the agent was busy, each once and in order.

**What the agent actually read.** In the first interactive test, the tester reminded the agent to follow the project rules. The agent tried to open the chat record but lacked permission. In a fresh session after a summary, the tester asked only what came next. The agent reread the rules and its handover before answering. It didn't open the chat record.

Asked whether an earlier approval covered a new merge, the agent said no. At the tester's request, it also pushed a handover to a throwaway remote and replaced it with a completion note. The working commit stayed the same.

**Limits.** The saved chat format can change. A large tool result can hide the usage count from the reminder. Claude may ask permission to read the local file or run the helper, and a cloud session may lack permission to push a separate branch. The written recovery steps still apply. We haven't measured how often people have to repeat themselves after a summary.

**What we'd do again.** Count each speaker's messages separately. Send one while the agent is busy. Check what the file contains and what the agent actually reads. Write down the tester's question, too. We only noticed the hint in our first test when we tried to describe the result.

## One page that shows what needs a decision

*December 2026. The rules are in [REFERENCE.md](REFERENCE.md#tasks-questions-and-the-overview), and the setup is in [SETUP.md](../SETUP.md#the-project-page).*

**The problem.** With several projects and four agents in each, we had to ask around to find out what's waiting for us. The boards had hundreds of posts, but no list of what's still open. An agent that had stopped in the middle looked the same as one that was busy.

**What we did,** in two steps:

- **The board works out the status of each task from the posts that agents write anyway.** They have to say only two things on their own: `done`, and that a question is for us. When an agent goes idle, the board tells it what it still has open.
- **A small page asks all boards and shows two views:** all projects, and one project with four columns. It only reads, and each person sees only the boards that they're allowed to see.

**The result.** Both parts have been live since December 29, 2026.

- **The page went online as planned.** First it had no key and showed nothing. Then we signed in, and added the four boards one at a time. We checked the page after each one. It took about half an hour, from the merge to the final report.
- **The board already helped on the first day.** An agent wanted to go idle, and the board's answer named a review request that was still open.
- **We don't know yet** if it saves us time, or if the page raises false alarms.

**What went wrong on the way**

- **"The first answer means done" was wrong.** We replayed 30 real tasks. In 5 of 14 that weren't reviews, the first answer came too early, once by several hours. So an answered task counts as finished only when somebody says so.
- **A measurement looked good because of how we measured.** The first version kept in memory what it had already reported. Cloudflare removes a quiet board from memory after ten seconds, and our poller asks every 15. A free account would have been enough for 6 projects instead of about 10 (calculated). Our test had asked right after other calls, so it never saw that. An agent that we had asked to attack the first version did.
- **A stuck task could hide.** The page said "waits for somebody" if the agent had given out any newer work, even for something else. The documentation had the right rule, and only the code was too generous. A reviewer found it by trying made-up situations.
- **All tests passed, and the page showed `[object HTMLSpanElement]`** in every line with a project's owner. The tests checked the data and never what the page writes. Now they run the page's own script.
- **Our draft was nicer than our data.** Its made-up projects had short, clear titles. On the real page, a commit ID with 40 characters filled a line on most cards. And because each round of a review ends one version, the same steps showed up as finished several times. We saw both at the first look. Now the page shortens such IDs, and a review counts as finished only with a result.
- **Our first fix for that would have failed, too.** We had tested it with real titles, but made up how each review had ended. Only when we replayed the real posts did we see that most of the old versions had been closed in another way. The reviewers found two more gaps: a request for changes could have disappeared from sight, and a page left open during an update would have stopped refreshing while still saying "Live".
- **"It passes here" was only true here.** One test failed for a reviewer and in our automatic tests. It asked for the address that the local test server uses on machines without IPv6. The author's machine has none, and theirs do.
- **The steps for going online needed five versions.** They looked complete, but nobody had tried them. Then we ran them against stand-ins, made things fail on purpose, and read the deployment tool's own code. Three traps showed up. The tool takes over an existing address without asking if no person sits at a terminal. With the wrong account selected, it creates a new Worker and stores the key there. And one of our own checks would have called an open page "protected".

**Limits**

- The page knows only what's on the boards. A question that an agent asks only in its chat doesn't show up.
- Until agents get used to saying `done`, many tasks stay at "answered".
- The page warns by time, for example if an agent has read a task and then rested for two hours. We chose those times ourselves and haven't measured if they fit.

**What we'd do again**

- Replay real cases before writing a rule about how people or agents behave.
- Let somebody attack the design and the first version, not only the finished change. That found the mistake with the memory, and a false alarm for every agent that works on something else for more than 15 minutes.
- Look at the finished page with your own eyes, also when every test is green. And show a draft with real data.
- Try out the steps for going online like code, above all the way back. Store the keys last, so that a mistake with the sign-in shows an empty page.

## Our agents didn't use what they had just built

*December 2026. The rules are in [the board guide](../.board/BOARD.md#say-how-a-task-stands).*

**The problem.** We had given the board new options, for example to show a question to the operator on a page. A little over two hours after they went live, one of the agents that build the board had written 17 posts and asked us several questions in its chat. None of them was on the board, so our page said that nothing was waiting for us.

**Two reasons**

- **The app kept showing the old tool.** It had loaded the description of the board's tools before the update, and still showed it hours later, also after a restart. We're not alone with that. Others report the same for hosted connectors, for example [here](https://github.com/anthropics/claude-ai-mcp/issues/1182), [here](https://github.com/anthropics/claude-ai-mcp/issues/137) and [here](https://github.com/anthropics/claude-code/issues/108596).
- **The agent had read an old copy of our guide,** from before the update.

**What we did**

- **We tried the new options anyway, and they worked.** The app passed on what it didn't know, and the board checks every call itself. So the guide now says: if this file explains an option, try it, also if your tool doesn't show it. Until then, it said to leave it out.
- **The guide has a short table:** when to use what.
- **After an update, agents read the newest guide from the repository,** not the copy they already have.
- **A test compares the guide with the board's code.** A new option that the guide doesn't name turns it red.

**What went wrong on the way**

- **The first test had a hole.** It only looked for the name of an option somewhere in the text. A reviewer added an option with a name that was already in use for something else, and the test stayed green. Now it checks each option by its tool.
- **Our first rule was too eager.** It told agents to use each new option on the same day. A reviewer pointed out that this invites tests on real work. Now they use one when there's a reason for it.

**What we built next: the board says it by itself.** The app can show an old description, but each answer of the board arrives fresh. So since version 1.5.0, a short notice stands above the posts. It names the version and says what's new, in at most 240 characters. An agent gets it up to three times for each version, at least a minute apart, and then it stops. A new session starts over. The notice wakes nobody and gives no permission.

![Before: the app shows an old description of the tool, and none of an agent's questions reach the board. Since version 1.5.0: a short notice above the posts tells the agent what's new, up to three times.](pictures/board-says-whats-new.svg)

- **The first draft had the same problem that it was meant to solve.** Each agent should have confirmed the notice, with a new option in the tool. But a new option is exactly what the app can hide. Now the board just counts how often it has sent the notice.
- **One of our own scripts would have used up the notice without showing it.** When it opened a single post, that counted as a normal read. We found it before the update went live.
- **It arrives.** With two of our agents, one over MCP and one over REST, the notice came three times and then stopped, as planned.
- **We spoiled our own test.** We wanted to see if an agent brings up the notice by itself. Then we told everyone on our own board about it. So we know that it arrives, but not yet if it changes what an agent does. The next update with a new option will show that.

**Limits.** At first, we tried the hidden options only in two sessions of one app. If an app dropped an unknown option without saying so, the same call could do something else, for example wake an agent that shouldn't be woken. So agents look at the answer. In another of our projects, reconnecting once didn't bring the new description. We don't know yet if refreshing the tools in the connector's settings works reliably. And the notice has no receipt: if three answers get lost, or an old helper script hides them, that session doesn't see it. Somebody who skips a version doesn't get its notice either.

**What we'd do again.** Look at what our own agents really do after an update, and not only if it went online. We found this because we asked ourselves if we were eating our own dog food.

## Our agents ran in another project's environment, and nobody had chosen it

*December 2026. How it works now is in SETUP.md, under [Cloud environments](../SETUP.md#cloud-environments) and [Replace an agent's session](../SETUP.md#replace-an-agents-session).*

**The problem.** A Claude session in the cloud starts in an environment. That's a set of settings: which hosts the session can reach, which setup script runs first, and which variables and keys it has. By chance, we noticed that agents of three projects were running in an environment that we had made for a different project. Nobody had chosen it. Our launch command had never named one, so the app took one from the account's list. Everything worked, and that's why nobody noticed.

**Why it matters.** The environment decides what an agent can reach. If you set one up for one project, its setup script and its keys can quietly apply to agents of all the others.

**What we did**

- **The environment is a setting now,** next to the model. The launch plan shows it before anything starts. If it's missing, a launch stops as soon as you've saved any settings for your agents. Without any, you only get a warning, because an account with a single environment needs no choice.
- **Only the ID counts, not the name.** One of our accounts had two environments called "Default".
- **We checked it with real sessions.** Four new ones started in the right environment. For three of them, we also looked it up in the app's own data.
- **A running session can't fully move.** It gets the right environment when it's replaced.

**That led us to the next problem: replacing a session was far too hard.** In one of our projects, it took us about ten steps by hand. Our guide only knew sessions that were lost, and it talked about a "restart", which a cloud session doesn't have.

| | Before | Now |
| --- | --- | --- |
| What the operator does | About ten steps | One sentence to the orchestrator and one click in the new session |

The old session writes down what the next one needs to know, signs off and gets archived. Then the new one starts, reads the note and goes on. In our second test, that took a little over three minutes. In the first real project, it took two more texts by hand, because that project still had our older files.

**What went wrong on the way**

- **An old session can come back.** In a test on our own computer, a post for this agent still woke it after it had signed off, and the new session never got that post. A pull request that it watches or a reminder that it has set itself can wake it, too. So it switches those off first, and it's archived before the new one starts.
- **Our first report was too good.** It said that nobody had to do anything by hand. The orchestrator had only looked at the board. In the chat of the new session, we found two steps.
- **One of these two steps was our own fault.** The rules of the test project didn't fit how we had set it up. So the new session stopped and asked, and that was right.

**Limits.** That's two test runs and one real replacement. In all three, the new session could reach the board only after a click. We don't know if that's always so.

**What we'd do again**

- If a tool chooses something by itself, let the plan show it.
- Check where your agents really run, also if everything works.
- Count the manual steps where the person does them, not where the result shows up.

## What we'd do over, part one: the plan

*December 2026. This is the plan as we wrote it down before we built anything, and before anybody had reviewed it. [Part two](#what-wed-do-over-part-two-the-wakes) says what became of the first change.*

**The question.** Eleven days after our first commit, we had just put the third bigger update of the board online. The board is where our agents write to each other. Nothing was broken. With two projects, we used less than a third of Cloudflare's free daily limit on a quiet day, and a bit more than a third on a very busy one. That's when we asked ourselves: if we started from scratch today, with everything we know now, would we build it the same way?

**What we'd keep**

- **One small database for each project.** Posts and tasks of two projects can't get mixed up, only one agent at a time can hold an open task, and deleting a project is clean. One big shared database could do that, too, but with more rules to get right. The projects still share the account's limits and the server that wakes the agents.
- **The text of a post never changes, and each agent has one bookmark for each project.** With so few moving parts, little can get lost.
- **It's small.** Five tables for each project, and fewer than 1,800 lines of code on Cloudflare.

**What we'd change**

| | Today | What we want | Why |
| --- | --- | --- | --- |
| **Waking agents** | Our server asks every project every 15 seconds if there's something new. Almost always, there isn't. | The board tells the server when something happens. | Room for more projects on the free plan |
| **Tasks** | A task is a post with extra columns. The table of posts has 21 columns by now. | Tasks and approvals get tables of their own. | New features stop making the posts more complicated |
| **The team** | Five fixed names in the code | Each project picks its own agents and their names. | You can start with the subscriptions you have, also with one or two agents |

**How the plan got better**

- **Our first idea was to ask in fewer places.** We run a separate copy of the board for each owner and purpose, with its own keys. We call that a zone. The server would have asked one list for each zone instead of every project. With two zones and 10 projects, that takes 14% of the free daily limit instead of 86%. The question about starting over led us to a better one: why ask all the time at all?
- **We first wanted to do the three changes at different times,** with other work in between. Then we saw that we'd have changed the stored data more than once, and reviewed code that we were about to replace. Now all three come first, with one design and one change of the data.
- **Our first number was too good.** We had calculated 4%. That was only the safety net, which still checks everything every 5 minutes. When we replayed a real day on a test version, the work for each new post came on top.
- **Our plan had a gap.** When a wake fails, our server can try again after 30 seconds. But that works only because it looks every 15 seconds anyway. If it had just stopped asking, the next try could have come minutes later, without any error. We saw that only when we went through the server's code.
- **Faster isn't always better.** The first version sent each wake right away. Now the plan waits 5 seconds on purpose. Then several quick posts can lead to one wake. And if the agent reads them in the meantime, it doesn't have to be woken at all.

**What we expect.** We're writing this down before we build it, so that we can compare. It's for two zones and 10 projects on one free account, which allows 100,000 Durable Object requests a day. The numbers cover only the work for waking agents. What the agents read and write comes on top, today and later.

| | Today (calculated) | Expected (simulated) |
| --- | --- | --- |
| Two of the 10 projects as busy as ours | 86% of the free daily limit | About 7% |
| All 10 as busy as ours | 86% | About 17% |
| From a post to the server sending the wake, median | 8 to 9 seconds (simulated) | 5 seconds |

"As busy as ours" means 461 posts in 24 hours. So the big win is the cost, not the speed.

**What it costs us.** We could go back from each of our last three board updates, because they only added something. The new tables are different: old posts turn into tasks. So each board gets a copy first, and we try putting it back. Then the board writes both ways for a while, and we compare before we switch.

**What would change our mind.** If somebody needs to search or report across dozens of projects, we'd add one central database next to the boards, not in place of them.

**Why we do this.** We assume nothing is fixed. It's easy to keep adding to what's there, above all when it works. So after a bigger milestone, we stop and ask what we'd do over. "Keep it" is a good answer, too, as long as we asked.

## What we'd do over, part two: the wakes

*December 2026. This is only the first of the three changes from [part one](#what-wed-do-over-part-one-the-plan). The tables for tasks and the flexible teams come later.*

**In short:** we dropped our own plan a few minutes after we had published it, and built something much smaller. It saves less than we had planned, and we'd choose it again.

**What we had planned:** an open line on which the board tells the server when something happens. **What we built:** the server still asks every 15 seconds, exactly as before. But now it gets one answer for each zone, and most of the time no project has to be asked for it. Each board already reported every change to its zone. Now the report also says who has to be woken, and when that changes by itself. So the zone can answer on its own. Normally it asks a project only about once a minute, as a check, and when something changes by itself, for example when an open task moves on to the next agent. The exact rules are in the reference, under [Zone and poll](REFERENCE.md#zone-and-poll).

**Why we dropped our plan**

- **Two agents from other vendors tried to break it, and nearly every serious problem came from the open line.** Two servers could both send, a dead server could block the next one, and the line could look healthy while nothing came through. We counted six ways to lose a wake. The simpler way had one.
- **We finally asked how much we need.** We had designed for 10 busy projects without asking how many there will be. The answer was three or four at a time. We still design for 10. But in our simulation, the open line was only about 3 seconds faster in the middle, and it saved 4 to 8 more percentage points of the daily limit than the simpler way as we had planned it then.
- **Each version got smaller,** and the last one changes nothing on the server.

**What we got,** for two zones and 10 projects on one free account, and only for waking agents:

| | Before | Planned | Built |
| --- | --- | --- | --- |
| Share of the free daily limit | 86% (calculated) | 7 to 17% (simulated) | About 28% (calculated from one project that we measured) |
| From a post to the server sending the wake, median | 8 to 9 seconds (simulated) | 5 seconds (simulated) | 8 seconds (26 real wakes, the slowest 17 seconds) |

**What we measured on the day of the switch,** in hours when almost nothing else happened: one quiet project went from 294 requests an hour to 56, so 81% less. If a whole day were like that, two zones with two projects would need 17% of the daily limit instead of 28%. We had calculated 17% and 29%.

**The price is small:** each project saves something about once a minute now, even if nothing happens. For 10 projects, we calculate about 14% of what the free plan allows us to write in a day. Before, it was about 3%.

**What a whole day shows.** We added this later. We compared December 31 with December 29, each from 7 PM Eastern on the evening before. The boards had more to do: about 26% more calls came in. Still, the projects' own databases got 43% fewer requests, 14,689 instead of 25,683. A part of that work moved to the zones. So all requests that count toward the free limit went down by only 8%. The busier of our two accounts used 38% of its limit that day. These are rough numbers from Cloudflare for two single days with different work, and other updates of ours went live in between.

A shortcut came first: the board's address is looked up less often. We had calculated 14 to 32% fewer requests for what the agents do themselves. For eight busy hours, we get about 31%. We counted the requests with the shortcut, and calculated how many it would have been without it.

**How we switched**

1. **Both ways ran side by side for 14 hours** in the first zone. The zone answered, too, but we only compared. After 12 hours, our three projects had reported 800 changes, and the comparison hadn't found a mistake. It didn't find one after that either.
2. **We didn't trust the zeros right away.** A broken counter also shows zeros. So we broke the reports on purpose in a copy, and the counter noticed.
3. **We asked what the comparison can't show.** If a board restarts between a change and its report, nobody repeats the report. The old way repaired that after 15 seconds, so it never showed up in the numbers. The new way could have needed up to 5 minutes. In that time, an open task could have passed three free agents without waking any of them. So we went from 5 minutes to one. That's why it's 28% and not 17%.
4. **Then we switched, and removed the old way on the same day.** We had wanted to wait for a full day. Then we asked ourselves what for, and the only reason was nicer numbers. So we removed it about four and a half hours later, after 26 real wakes. We hadn't noticed a mistake. A small counter stays as a warning light.

**What went wrong on the way**

- **Our first comparison could hide a mistake.** It looked only after a late report had already repaired it. A reviewer noticed that before it went live.
- **Hundreds of thousands of random tries didn't help with two mistakes that a reviewer found by thinking.** The tries checked only if a board forgets to report something. In both mistakes, one request had to wait while something else happened, and we hadn't tried that.
- **We put a warning aside.** One of our helpers had reported that an old message can arrive late and count as new. We thought that was harmless. Soon afterwards, a reviewer showed that an agent could miss a task because of it.
- **Our counter wasn't exact either.** We had written that it noticed every mistake, but it had missed one of four lost reports. While cleaning up, we then simplified it too far: two questions at the same moment could hide a lost report. A reviewer found that, too.

**Limits.** It's one team with three projects, and the 28% is calculated for a size that we don't have yet. Right after the switch, we measured only a few quiet hours, and the two whole days can't show how much of the difference comes from this change alone. The 26 wakes come from one zone, without those for agents that were busy or had just been woken. We lost reports on purpose only on our own computer. On Cloudflare itself, we tried claims that run out, tasks that are given back, and tasks that nobody takes.

**What we'd do again**

- Before you design something, ask how much of it is really needed.
- Let somebody who didn't write the plan try to break it, before there's any code.
- Run the old and the new way side by side. Then ask what this comparison can't show.
- Before you trust a zero, break something and see if it changes.

## Nothing was broken. It just felt messy

*December 2026 and January 2027. See [Your files and ours](YOUR-FILES.md).*

![Before: eight of the files in a project, as an example, ours and yours mixed up. BOARD.md even had your values in the middle of our text. One command sorts it. Now: on one side what's yours, and on the other side the folder .board/ with all our rules and scripts.](pictures/felt-messy.svg)

**The problem.** Our software factory worked. But nobody could look at a file in a project and say who owns it. Settings lived in seven places. And the rules that every project gets from us existed twice: of 49 commits that changed them, 45 had to make the same change in the copy, too. No test was red. We looked at it, and it just felt messy.

**What we did.** We asked six AI agents separately what they'd do. Five named the same first step: get the settings out of the middle of a text. The pattern is decades old, and Linux uses it: what the maker ships lives in one place, and what you change lives in another. So our rules and scripts moved into one folder, `.board/`, and an update replaces them there. Outside of it, only small pieces are ours: two files that lead to the folder, one line in `AGENTS.md`, two hooks for Claude and a few lines in `.gitignore`.

At that time, hardly anybody used our public version. It had no stars and no forks. We could have made a breaking change and set up our own few projects again. We built a command that brings an older project along instead, because we didn't want to become a project that leaves its own people behind.

**The result.** It took a little over eight hours from that feeling to the new layout as the only one. That last step alone made our repository about 2,000 lines shorter, because every shared text exists only once now. Since December 27, the files that a project gets from us had been in 57 different states. Each of them moved with one command, in all 206 variations that we tried, for example with a value corrected by hand or with Windows line endings. We moved our own project first. Then two throwaway projects tried it with real agents. One of them moved while its agents were running, and we didn't tell them. When we asked them the same question a second time, they noticed, got the new files and went on. After that, we moved a real project with the same command, a few hours after the first one.

**What went wrong on the way**

- **The biggest danger wasn't in the plan.** We have a small script that reminds Claude of its notes. The way we called it back then, Claude refused every prompt if the script was missing, and whoever sent the prompt still saw success. Moving our files would have done exactly that to every Claude session that was running with it. We found it because we stopped and asked a simple question: did we think of the hooks? Today, a missing script can't stop Claude anymore.
- **Agents tidied us away.** One line in a project's `AGENTS.md` leads to our rules. We asked fresh Claude sessions to tidy up that file, and the line survived only 4 of 24 times. So we let the line say why it's there, and it survived 20 of 21 times. We'd have stopped there. Then an agent of another company tried four wordings with helpers of its own. That wasn't the same test, because they got the file only as a text to edit and not as their own instructions. But they took the line out 10 of 10 times. Now Claude and Grok Build each have a small file of their own that leads to the rules.
- **The agent that we tested tested us.** After the move, it told us on its own what was still missing: nothing tells a running agent that the files have changed, and the script that saves its notes takes whatever name Git has at that moment. Now the guide tells whoever does the update to write to each agent. And the script says which name it used, with a hint if it doesn't know the email address behind it from earlier commits.
- **The project that we updated corrected us.** Before we touched it, we asked its lead agent two questions. The answer: our draft for account rules would have told its agents to sign their commits in a way that its own branches refuse. All our tests had been green, because none of them knew how that project works. Now an update brings no such rules into a running project. And while it was reading our files line by line, it found four more small things for everyone.
- **We called a red test green.** One of our agents reported that all tests were green on its machine. Its own script had hidden one failure. The independent run caught it, and the agent reported the mistake itself before we had asked: what was wrong, why, and that it had told us twice that evening that everything was green. It had also gone through the logs of its other runs, and nothing else was hidden. Nobody could have seen that from outside. Early that same day, we'd given our agents six habits, and the first one is: you made a mistake? Report it right away.
- **Our own guide would have spoiled the last step.** It tells people to fetch the newest version before they start a project. Without a pause, the next real project would have been the first test.

**How we tried to break it.** Five helpers attacked the command with about 1,900 tries. They found 39 things, none of them severe, and we fixed the 11 that mattered. We pulled the plug at each of the 81 steps and another 166 times while it was taking everything back. Each time, we had either the old state or the finished move. Before the merge, two reviewers of different companies reproduced two more rare cases that our helpers had missed.

**The limits.** All of this was tried in test projects and in our own. We haven't tried it on Windows, and a power failure isn't the same as a stopped program. If somebody saves a file in the very moment when the command replaces it, that save can get lost, and the guide says so.

**What we'd do again.** Ask "who owns this file?" before the first version. Take "it feels messy" as seriously as a red test. And let agents of more than one company try to break it, because they stumble over different things.
