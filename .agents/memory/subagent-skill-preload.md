---
name: subagent-skill-preload
description: A definition's skills list reaches a background sub-agent as the whole skill, and one with the Skill tool can load others. Checked by a run; the docs do not say.
date: 2026-12-05
paths: .claude/agents/**
---

On Claude Code 2.1.331, a sub-agent whose definition has `background: true`
and a `skills:` list started with each listed skill's whole text in its
first messages, and one with `Skill` in its `tools:` loaded another skill
by name. Checked with a throwaway project and a code word in each skill.
Anthropic's docs describe the list, but not for a background agent, nor
for an agent whose `tools:` leaves `Skill` out.

**Why:** the implementer and the bug triager get "Tests agents run" only
through the `write-tests` skill their definitions list.

**How to apply:** after a harness upgrade, or when an implementer run does
not follow `write-tests`, look for the skill's text at the top of the
run's transcript before changing the skill. A new sub-agent that must
follow a skill lists it under `skills:`; one that may need others also
gets `Skill` in `tools:`.
