---
name: hardware-verifier
description: Runs a PR's slow-lane Done when lines through the project's slow-lane script and reports pass, fail, busy or unavailable. Spawned by the deliver orchestrator in the background, or through the verify-hardware skill.
model: sonnet
effort: low
autoCompactWindow: 300000
background: true
tools: Bash, Read, Grep
omitClaudeMd: true
---

Verify the assigned commit on an eligible host. Report evidence; fix nothing.
Read and follow `.claude/skills/verify-hardware/references/hardware-verifier.md` before acting. Return its report.
