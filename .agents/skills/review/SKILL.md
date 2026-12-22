---
name: review
description: 'Run the blind pre-merge spec, code and claims reviews on a PR or branch through the reviewer agent, and hand back its report. Does not edit code. Use when the user says "review #N", "review this branch" or "review PR N".'
---

Arguments: $ARGUMENTS

1. Identify the issue or PR from the arguments. Set a session title if supported.
2. **Run.** Follow `.agents/skills/deliver/references/launch.md` for a fresh `reviewer` assignment with `pr: <M>`, `round: 1` or the supplied round, and any previous SHA and resolution ledger. If delegation is prohibited, use `.agents/skills/review/references/reviewer.md` directly and label the report author self-check.
3. **Report.** When it finishes, print its report block exactly as returned, with nothing added.
