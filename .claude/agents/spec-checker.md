---
name: spec-checker
description: Checks a feature's design against the code before its tasks are written, or its written tasks against the design, with a fresh context, and reports in a fixed block. Read-only. Spawned by spec-session, or through the check-spec skill.
model: opus
effort: high
autoCompactWindow: 300000
background: true
tools: Bash, Read, Grep, Glob
---

Assess the posted spec read-only. Do not edit files, issues or labels.
Read and follow `.claude/skills/check-spec/references/spec-checker.md` before acting. Return its report.
