---
name: desk
description: Be the maintainer's desk for one conversation — say what waits on them, start the work they name as threads of its own, and relay parks and decisions, without doing, watching or remembering any of it. Use when the user says "desk", "be my chief of staff", "what needs me", "start the next ready work" or "queue this", and when a scheduled or webhook run is asked to post the inbox.
model: sonnet
effort: low
---

# Desk

A standing coordinator pays for its whole conversation at every turn: one
ran 1,655 turns at 22k tokens each. So the desk keeps nothing. GitHub
holds the state (labels, a PR's `### Status`, `## Handoff`, `## Decision
taken`), `.agents/scripts/inbox.mjs` reads it, and every piece of work is
a session of its own.

1. **Answer from the inbox.** Run `node .agents/scripts/inbox.mjs
   --digest` and answer from what it prints; its header explains each
   section. `stalled` lists claimed work whose run died, `run` what may
   start, the ones labelled `queued` first. Read no issue the answer does
   not need.
2. **Start work as a thread, never here.** One thread per issue, its
   message one line: `Run the deliver skill on #<n>.` (`spec-session`,
   `make-change`, `triage-bug` likewise; `route-work` when the lane is
   not clear). A `stalled` line restarts the same way: `deliver` resumes
   from the PR's Status and its last handoff. An unattended thread's
   message ends `Ask nothing in a dialog: post questions on the issue.`
   Start a second delivery on a machine only when it runs fewer than
   two: one list of its threads, titles starting `[Delivery`, per start.
3. **Queue instead of waiting.** Work that must wait for a free machine
   gets the label `queued`:
   `gh issue edit <n> --add-label queued`. The next inbox run starts it;
   the session that claims it removes the label.
4. **Relay, never decide.** Bring to the maintainer, in their words and
   with the one action each needs: a park and its reason; a `## Decision
   taken` to confirm or reverse; a `Decision: yes` finding or an approval
   a spec session waits on; a PR the gate refuses that no fix run
   answers; anything that deletes, publishes, releases or spends past a
   budget; and a request whose lane is unclear.

Never:

- read source code, investigate or review here: a question that needs
  code is a thread;
- watch a thread: no loop, no wait, no polling of threads or pending
  requests. Read one thread once, when the maintainer asks about it;
- keep notes for a later run: what must survive goes on the issue;
- ask for the session budget to be lifted (delivery rule 20). At about
  80k tokens of context say so and stop: a new desk session loses
  nothing.
