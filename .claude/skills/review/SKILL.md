---
name: review
description: 'Run the blind pre-merge spec, code and claims reviews on a PR or branch through the reviewer agent, and hand back its report. Does not edit code. Use when the user says "review #N", "review this branch" or "review PR N".'
---

Arguments: $ARGUMENTS

1. **Title.** Rename this session with `mcp__ccd_session_mgmt__set_session_title` (`session_id: "self"`; load it with ToolSearch first) to `[Review PR #M] <PR title>`, read with `gh issue view` or `gh pr view`. Skip this step when the arguments name no issue or PR, or the tool is missing or declined: the title never stops the run.
2. **Run.** Follow `.claude/skills/deliver/references/launch.md` for a fresh `reviewer` assignment with `pr: <M>`, `round: 1` or the supplied round, and any previous SHA and resolution ledger. If delegation is prohibited, use `.claude/skills/review/references/reviewer.md` directly and label the report author self-check.
3. **Report.** When it finishes, print its report block exactly as returned, with nothing added.
