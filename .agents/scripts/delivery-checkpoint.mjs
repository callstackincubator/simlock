#!/usr/bin/env node
// delivery-checkpoint.mjs export <Status-file> <head> <base> > private.json
// delivery-checkpoint.mjs import <Status-file> <head> <base> --released < private.json
// Only a clean, stopped standalone delivery travels. Use the same trusted private channel
// as the issuing clone's journal. The digest detects drift, never authenticates the sender.
// No live bindings, transcripts, paths or launch rights travel with the receipts.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readState } from "./deliver-step.mjs";
import { attemptId, directory, journal, measuredRows, once, revision } from "./journal.mjs";

function checkpoint([action, file, head, base]) {
  const state = readState(readFileSync(file, "utf8"));
  const q = state?.quality;
  if (!q || !state.pr || q.pending || q.handoff || q.feature || state.stacked || state.also)
    throw new Error("need a standalone PR with no pending assignment or handoff");
  checkCandidate(q, head, base);
  return transfer(action, state, head, base);
}

function checkCandidate(q, head, base) {
  if (
    ![head, base].every((sha) => /^[a-f0-9]{40}$/.test(sha)) ||
    q.head !== head ||
    q.base !== base
  )
    throw new Error("refresh the candidate head and base");
}

function transfer(action, state, head, base) {
  const key = revision(state);
  if (action === "export") return exportRows(state, key);
  if (action !== "import" || !process.argv.includes("--released"))
    throw new Error("confirm the original writer stopped and released ownership with --released");
  const data = JSON.parse(readFileSync(0, "utf8"));
  const rows = data.receipts;
  if (
    data.key !== key ||
    !Array.isArray(rows) ||
    !rows.length ||
    revision(rows) !== data.digest ||
    rows.some(
      (r) => !attemptId(r.id) || r.issue !== state.issue || !r.ended || r.outcome === "prepared",
    )
  )
    throw new Error("checkpoint does not match stopped delivery");
  checkReceipts(rows, state, head, base);
  const local = journal().filter((r) => r.issue === state.issue);
  if (local.some((r) => !rows.some(({ id }) => r.id === id)))
    throw new Error("reconcile conflicting local delivery before import");
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  for (const { usage, ...row } of rows) {
    const path = join(directory(), row.id + ".json");
    once(path, JSON.stringify(row), "conflicting local attempt");
    once(path + ".usage", JSON.stringify(usage), "conflicting usage");
  }
  return { issue: state.issue, imported: rows.length };
}

function exportRows(state, key) {
  const rows = journal().filter((r) => r.issue === state.issue);
  if (!rows.length || rows.some((r) => !r.ended)) throw new Error("reconcile pending journal work");
  const totals = new Map(
    measuredRows(false, (r) => r.issue === state.issue).map((r) => [
      r.id,
      { tokens: r.tokens, costUsd: r.cost, estimatedUsd: r.estimatedUsd },
    ]),
  );
  const receipts = rows.map(
    ({
      id,
      issue,
      pr,
      stage,
      head,
      base,
      branch,
      profile,
      flow,
      started,
      ended,
      outcome,
      report,
      resultHash,
      combined,
      target,
      formatError,
    }) => ({
      id,
      issue,
      pr,
      stage,
      head,
      base,
      branch,
      profile,
      flow,
      started,
      ended,
      outcome,
      resultHash,
      combined,
      target: { model: target.model },
      formatError,
      usage: totals.get(id),
      report: report?.text ? undefined : report,
    }),
  );
  return { key, receipts, digest: revision(receipts) };
}

function validReceipt(row, stage) {
  if (!row?.report) return false;
  if (stage === "combined")
    return (
      row.stage === "acceptance" && row.combined && row.report.claims && row.outcome === "pass"
    );
  return row.stage === (stage === "copy" ? "verify" : stage);
}

function checkReceipts(rows, state, head, base) {
  const q = state.quality;
  for (const stage of ["combined", "acceptance", "discovery", "docs", "verify", "copy"]) {
    if (!q[stage]) continue;
    const row = rows.find((r) => r.id === q[stage]);
    if (
      !validReceipt(row, stage) ||
      row.head !== head ||
      row.base !== base ||
      row.pr !== state.pr ||
      row.branch !== state.branch
    )
      throw new Error("missing pinned receipt for " + stage);
  }
}

try {
  console.log(JSON.stringify(checkpoint(process.argv.slice(2))));
} catch (error) {
  console.error("delivery-checkpoint: " + error.message);
  process.exitCode = 2;
}
