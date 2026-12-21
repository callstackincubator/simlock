---
name: check-spec
description: 'Check a posted feature with a fresh spec-checker agent, its design before the tasks are written or its tasks after, before a ready label is set. Read-only. Use when the user says "check the spec of #N".'
---

Arguments: $ARGUMENTS

1. Identify the issue or PR from the arguments. Set a session title if supported.
2. **Run.** Follow `.agents/skills/deliver/references/launch.md` for one fresh `spec-checker` assignment with `issue: <N>` (parent feature for a task) and `scope: tasks` for a feature with open sub-issues, otherwise `scope: design all`. Choose the tier and questions as in [the design check](../spec-session/design.md#check).
3. **Report.** Print the report block exactly as returned, with nothing added.
