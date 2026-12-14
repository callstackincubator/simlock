---
name: skill-list-budget
description: Claude Code drops skill descriptions, least-invoked first, when its skill list is over budget, so a new skill can show as a name only.
date: 2026-12-05
paths: .claude/skills/**
---

Claude Code gives the list of skill names and descriptions a share of the
context window. Over it, descriptions are dropped starting with the skills
invoked least on that machine, and the skill stays in the list by name
only. A new skill has never been invoked, so it loses first. Seen on
Claude Code 2.1.331 on a machine with about fifty personal skills: five of
this repository's skills had no description.

**Why:** a skill with no description triggers on its name alone, and
nothing reports the loss.

**How to apply:** name a skill for its task, verb first, so the name alone
says when to load it. `skillListingBudgetFraction` in
`.claude/settings.json` sets the share; `/doctor` and `/context` show what
was cut. When a skill does not trigger, check this before rewording its
description.
