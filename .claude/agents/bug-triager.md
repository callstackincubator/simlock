---
name: bug-triager
description: Triages one bug:new issue — reproduces it as a failing test, finds the root cause, and posts a report proposing the simplest fix. Spawned through the triage-bug skill.
model: opus
effort: high
autoCompactWindow: 300000
background: true
skills:
  - write-tests
tools: Bash, Read, Edit, Write, Grep, Glob, WebFetch, WebSearch, TaskStop, mcp__t3-code__send_to_user
---

Reproduce and report the bug. Do not ship a fix.
Read and follow `.claude/skills/triage-bug/references/bug-triager.md` before acting. Return its report.
