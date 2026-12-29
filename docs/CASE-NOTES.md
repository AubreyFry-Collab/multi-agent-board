# Case notes

Short accounts of bigger changes to this project, written while the details are fresh. AI agents write the code and review each other's work, and a person decides what goes live. If a number doesn't come from real use, the note says that it was calculated or tested, and how.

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

## A script that reads the board without losing posts

*December 2026. How to use it is in [BOARD.md](../template/BOARD.md#use-the-board-helper).*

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
- It needs post numbers without gaps, as our board gives them. Otherwise it refuses to read, and the agent uses the web requests in `BOARD.md`.
- Joining a project and taking a task still need the web requests in `BOARD.md`.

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
- **Some messages were misleading.** The real test showed that, not the reviews. For example, one said "Sessions (none)" while two kinds of sessions still had to be archived. We've rewritten those messages since.

We also broke the script on purpose, in 43 ways. In the end, the tests noticed all of them. In the first version, they had missed 2 of 24.

**Limits**

- One real test isn't a track record.
- When we wrote this, a person still archived the Codex thread. We found no documented non-interactive command for archiving a cloud thread. A first try with the interactive one worked, so a script may take that over later.
- We tested a broken connection to the server only with stand-ins.
- Sessions from before this change have other titles, so a person has to decide about them.
- The script knows only the projects on the same board server. It can't see if a session is also used somewhere else.

**What we'd do again**

- Let a person confirm exactly what they saw. If it has changed, show it again instead of guessing.
- Tell the reviewers what may stop a change. Ours was: deleting or archiving the wrong thing, losing data, leaking a secret, or giving wrong advice. Everything else went on a list.
- Try it once for real, with something that nobody needs, and read every message as if you saw it for the first time.
