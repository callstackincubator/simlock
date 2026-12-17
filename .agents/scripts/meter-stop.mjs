#!/usr/bin/env node
// Stop hook for local T3 children. Exact task text identifies a Claude transcript;
// opaque rollouts need the Codex hook's session binding and the matching entry call.
// An incomplete export leaves usage unknown and never blocks the worker's report.
import { readFileSync } from "node:fs";
import { firstPrompt } from "./transcripts.mjs";
import { journal, meter, revision } from "./journal.mjs";
import { transcriptUsage } from "./journal-usage.mjs";
import { records } from "./usage.mjs";

function capture(input) {
  const file = input.agent_transcript_path ?? input.transcript_path;
  if (!file) return;
  if (input.assignment?.id) {
    const row = input.assignment;
    const items = records(file);
    const entry = `worker-role.mjs enter ${row.id}`;
    if (
      !items.some(
        (item) => item.type === "response_item" && JSON.stringify(item.payload).includes(entry),
      )
    )
      return;
    meter(row, transcriptUsage(row, items, true));
    return;
  }
  const prompt = firstPrompt(file);
  if (!prompt.startsWith("ledger:")) return;
  const hash = revision(prompt);
  const row = [...journal(), ...journal(true)].find((r) => r.promptHash === hash);
  if (row) meter(row, transcriptUsage(row, records(file)));
}

try {
  capture(JSON.parse(readFileSync(0, "utf8")));
} catch (error) {
  console.error(`Usage unavailable: ${error.message}`);
}
