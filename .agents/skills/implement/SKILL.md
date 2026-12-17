---
name: implement
description: 'Implement one claimed task or bug one use case at a time (build, audit), or apply review or hardware findings to its branch, through the implementer agent. Use when the user says "implement #N".'
---

Arguments: $ARGUMENTS

1. Identify the issue or PR from the arguments. Set a session title if supported.
2. **Run.** Follow `.agents/skills/deliver/references/launch.md` for a fresh `implementer` assignment with the arguments as `key: value` lines and one `mode:`. Use `build` until no outcomes remain or progress stops, then `audit` with the pinned PR commits; `refactor` alone for refactors; `fix` with the findings. Wait between assignments. Stop at `spec needs` under `open`.
3. **Report.** Print the last report block exactly as returned, with nothing added.
