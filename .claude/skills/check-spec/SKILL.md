---
name: check-spec
description: 'Check a posted feature with a fresh spec-checker agent, its design before the tasks are written or its tasks after, before a ready label is set. Read-only. Use when the user says "check the spec of #N".'
---

Arguments: $ARGUMENTS

1. **Title.** Rename this session with `mcp__ccd_session_mgmt__set_session_title` (`session_id: "self"`; load it with ToolSearch first) to `[Spec check #N] <issue title>`, read with `gh issue view`. Skip this step when the arguments name no issue, or the tool is missing or declined: the title never stops the run.
2. **Run.** For a task, take its parent as the issue. List the issue's open sub-issues (`gh api graphql`, `subIssues`). Start one `spec-checker` with `#<N> tasks` if there are tasks, otherwise `#<N> design all`. Split only independent consequential questions across lenses. Do not do their work yourself.
3. **Report.** When they finish, print each report block exactly as returned, with nothing added.
