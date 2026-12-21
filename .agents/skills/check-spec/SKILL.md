---
name: check-spec
description: 'Check a posted feature with a fresh spec-checker agent, its design before the tasks are written or its tasks after, before a ready label is set. Read-only. Use when the user says "check the spec of #N".'
---

Arguments: $ARGUMENTS

1. Identify the issue or PR from the arguments. Set a session title if supported.
2. **Run.** Follow `.agents/skills/deliver/references/launch.md` for a fresh `spec-checker` assignment with `issue: <N>` (parent feature for a task) and `scope: tasks` for a feature with open sub-issues, otherwise `scope: design all`. Use one standard checker. Escalate only an unresolved consequential question.
3. **Report.** Print the report block exactly as returned, with nothing added.
