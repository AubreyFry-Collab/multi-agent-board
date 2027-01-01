# Project brain

Replace the prompts as the project takes shape. Keep durable context here and
use the [board](.board/BOARD.md) for handoffs and short-lived updates.

## Goal

- **Outcome** — Who benefits and what changes for them?
- **Done when** — What observable result proves success?

## Architecture & Key Decisions

Describe the main components, how data moves between them, and trust boundaries.

| Date | Decision | Rationale | Revisit when |
| --- | --- | --- | --- |
| | | | |

## Current Status

- **As of** — Date of the last verified update
- **Working** — What has been built and verified
- **Next milestone** — What remains and what blocks it

## Active Workstreams

| Workstream | Owner | Next step | Dependencies |
| --- | --- | --- | --- |
| | | | |

## Ideas and Problems

What gets in the agents' way, and ideas for improvements or new features.
When something goes wrong, add one line: what happened, why, and what we do
differently now. If it could happen again, turn it into a rule or a test.

| Idea or problem | Cost or benefit | Reported by | Status |
| --- | --- | --- | --- |
| | | | |

## Open Questions

- [ ] What needs a decision, who owns it, and when is it needed?

## Key Links

Use repository-relative links and issue or pull request numbers for the plan,
design notes, and runbooks.

## Conventions

- **Development** — Setup, build, test, and lint commands
- **Short list** — One command for the tests that check something over the whole
  project. When CI goes red on a test outside it, add that test to it.
- **Review** — Branch naming, required checks, and merge process
  - **Merging to `main`:** needs the operator's OK each time, given directly in the
    session that merges. The setup commits pushed before the agents start are the
    only exception. If the operator loosens this, write the new rule and its date here.
