---
name: verify-hardware
description: 'Run a PR''s slow-lane Done when lines on real devices on this machine and report pass, fail, busy or unavailable. Use when the user says "verify #N on hardware".'
---

Arguments: $ARGUMENTS

1. **Title.** Rename this session with `mcp__ccd_session_mgmt__set_session_title` (`session_id: "self"`; load it with ToolSearch first) to `[Hardware PR #M] <PR title>`, read with `gh issue view` or `gh pr view`. Skip this step when the arguments name no issue or PR, or the tool is missing or declined: the title never stops the run.
2. **Run.** Follow `.claude/skills/deliver/references/launch.md` for a fresh `hardware-verifier` assignment with `pr: <M>`, the branch, full head, Done when lines and any test files. Launch only on the designated spare. Report unavailable when it cannot run.
3. **Report.** When it finishes, print its report block exactly as returned, with nothing added.
