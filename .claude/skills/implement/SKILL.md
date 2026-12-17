---
name: implement
description: 'Implement one claimed task or bug one use case at a time (build, audit), or apply review or hardware findings to its branch, through the implementer agent. Use when the user says "implement #N".'
---

Arguments: $ARGUMENTS

1. **Title.** Rename this session with `mcp__ccd_session_mgmt__set_session_title` (`session_id: "self"`; load it with ToolSearch first) to `[Implement #N] <issue title>`, read with `gh issue view` or `gh pr view`. Skip this step when the arguments name no issue or PR, or the tool is missing or declined: the title never stops the run.
2. **Run.** Follow `.claude/skills/deliver/references/launch.md` for a fresh `implementer` assignment with the arguments as `key: value` lines and one `mode:`. Use `build` until no outcomes remain or progress stops, then `audit` with the pinned PR commits; `refactor` alone for refactors; `fix` with the findings. Wait between assignments. Stop at `spec needs` under `open`.
3. **Report.** Print the last report block exactly as returned, with nothing added.
