#!/usr/bin/env node
// Stop hook for local T3 children. Exact task text identifies a Claude transcript, the last
// assignment's when the worker was continued;
// opaque rollouts need the Codex hook's session binding and the matching entry call.
// An incomplete export leaves usage unknown and never blocks the worker's report.
import { readFileSync } from "node:fs";
import { firstPrompt } from "./transcripts.mjs";
import { journal, meter, revision } from "./journal.mjs";
import { promptTexts, transcriptUsage } from "./journal-usage.mjs";
import { records } from "./usage.mjs";

function capture(input) {
  const file = input.agent_transcript_path ?? input.transcript_path;
  if (!file) return;
  if (input.assignment?.id) {
    const row = input.assignment;
    meter(row, transcriptUsage(row, records(file), true));
    return;
  }
  if (!firstPrompt(file).startsWith("ledger:")) return;
  const items = records(file);
  const last = items.flatMap(promptTexts).findLast((text) => text.startsWith("ledger:"));
  const hash = revision(last);
  const row = [...journal(), ...journal(true)].find((r) => r.promptHash === hash);
  if (row) meter(row, transcriptUsage(row, items));
}

try {
  capture(JSON.parse(readFileSync(0, "utf8")));
} catch (error) {
  console.error(`Usage unavailable: ${error.message}`);
}
