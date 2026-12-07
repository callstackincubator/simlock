---
name: transcript-hook-text
description: In a Claude Code transcript a hook's text is written more than once, so a raw grep counts each delivery about three times.
date: 2026-11-09
paths: .agents/scripts/transcripts.mjs, .agents/scripts/instruction-reads.mjs
---

A session's transcript is the `.jsonl` under the projects folder of the
Claude config directory; a sub-agent's is under `<session>/subagents/`,
with a `.meta.json` beside it that gives its `agentType`. A hook's text
appears there as an `attachment` record and again inside the
`api-request-blob` records of later requests. A retro on 2026-11-09 found
a raw grep for a hook's text about three times the real deliveries. The
two record types were seen again on Claude Code 2.1.331 (2026-12-05); the
ratio was not measured again.

**Why:** a count of how often a hook fired, or of how often an agent was
sent a file, is wrong by that factor when it greps the whole file.

**How to apply:** count from parsed records of one type, as
`.agents/scripts/transcripts.mjs` does with assistant messages, each API
message once.
