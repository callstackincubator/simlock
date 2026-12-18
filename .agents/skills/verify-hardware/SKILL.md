---
name: verify-hardware
description: 'Run a PR''s slow-lane Done when lines on real devices on this machine and report pass, fail, busy or unavailable. Use when the user says "verify #N on hardware".'
---

Arguments: $ARGUMENTS

1. Identify the issue or PR from the arguments. Set a session title if supported.
2. **Run.** Follow `.agents/skills/deliver/references/launch.md` for a fresh `hardware-verifier` assignment with `pr: <M>`, the branch, full head, Done when lines and any test files. Launch only on the designated spare. Report unavailable when it cannot run.
3. **Report.** When it finishes, print its report block exactly as returned, with nothing added.
