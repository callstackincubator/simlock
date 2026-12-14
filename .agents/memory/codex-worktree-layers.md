---
name: codex-worktree-layers
description: Codex CLI 0.167 reads a worktree's hooks from the main checkout's `.codex` folder, but its agents and skills from the worktree itself.
date: 2026-11-10
paths: .claude/settings.json
---

In a git worktree, Codex CLI 0.167 takes its hooks from the `hooks.json`
under `.codex` of the main checkout, and its agent definitions and the
skills under `.agents/skills` from the worktree. Read in Codex's source
(the function root_checkout_hooks_folder_for_dir in its config loader) on
2026-11-10, and not rechecked on a newer Codex since.

This repository has no `.codex` folder: the pull request that added one
(#1509) was closed without merging. `.agents/skills` is a link to
`.claude/skills`, so Codex finds the skills, and no hook of
`.claude/settings.json` runs for it.

**Why:** a branch cannot add or change a Codex hook for its own worktree,
so a hook that guards Codex runs only from what the main checkout has
checked out.

**How to apply:** when Codex support is added, keep the main checkout on a
commit that has the hooks, and trust them once with `/hooks`. Recheck the
loader first on the Codex version in use.
