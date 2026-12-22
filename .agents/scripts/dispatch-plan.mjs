#!/usr/bin/env node
// dispatch-plan.mjs < snapshot.json prints one action. No writes or T3 calls.
// Supply issue, parent (open feature number for a task, otherwise null), environmentId, projectId, available (picker slot), reconciled (writer
// and branch checked), worktrees, generation (stable per launch), profile and catalog.
// On recovery include owner {environmentId,threadId,runId,status}, handoff {runId,text},
// pending attempt, blocker and GitHub merged flag. Missing proof never releases a writer.
import { readFileSync } from "node:fs";
import { revision } from "./journal.mjs";
import { defaultProfile, profileOf, resolveRole, select } from "./model-policy.mjs";

const unknown = (reason) => ({ action: "unknown", reason });
const named = (value) => typeof value === "string" && value.trim().length > 0;

function outcome(input) {
  const { owner, handoff, pending, environmentId, issue } = input;
  if (!owner?.threadId || owner.environmentId !== environmentId)
    return unknown("recover on the original environment and thread");
  const threadId = owner.threadId;
  if (["running", "starting", "queued", "preparing"].includes(owner.status))
    return { action: "running", threadId };
  if (!completeMessage(owner, handoff))
    return unknown("read the complete final message of the matching run");
  if (input.merged === true && !pending) return { action: "done" };
  if (pending) return { action: "recover", threadId, pending };
  if (input.blocker) return { action: "parked", reason: input.blocker };
  return classify(handoff, issue, threadId);
}

function completeMessage(owner, handoff) {
  return !(
    !owner.runId ||
    handoff?.runId !== owner.runId ||
    !named(handoff.text) ||
    handoff.textTruncated
  );
}

function classify(handoff, issue, threadId) {
  const report = /^Run: #(\d+) +Merged: (.+?) +Parked: (.+?) +Waiting: (.+)$/m.exec(handoff.text);
  if (!report || Number(report[1]) !== issue)
    return unknown("reconcile the handoff with PR Status");
  const [, , merged, parked, waiting] = report;
  if (parked !== "none") return { action: "parked", reason: parked };
  if (waiting !== "none") return { action: "waiting", reason: waiting };
  if (merged !== "none") return unknown("confirm merge on GitHub");
  return { action: "resume", threadId };
}

function plan(input) {
  const { issue, environmentId } = input;
  if (!Number.isSafeInteger(issue) || issue < 1 || !named(environmentId))
    return unknown("identify issue and environment");
  if (input.owner || input.pending) return outcome(input);
  if (input.merged === true) return { action: "done" };
  if (input.blocker) return { action: "parked", reason: input.blocker };
  return newStart(input);
}

function newStart(input) {
  if ((input.role ?? "parent") === "parent" && input.parent !== null) {
    if (!Number.isSafeInteger(input.parent) || input.parent < 1 || input.parent === input.issue)
      return unknown("check the parent feature before starting a delivery");
    return { action: "feature", issue: input.parent };
  }
  if (input.available !== true) return { action: "queued" };
  return launch(input);
}

function launch(input) {
  const { issue, environmentId, projectId, catalog, generation, worktrees } = input;
  if (
    !named(projectId) ||
    !named(generation) ||
    input.reconciled !== true ||
    !Array.isArray(worktrees)
  )
    return unknown("check local branches, worktrees, writer and project before launch");
  if (catalog?.environmentId !== environmentId)
    return unknown("refresh capabilities on the selected host");
  const holders = worktrees.filter(
    (r) =>
      r.worktreePath &&
      !r.isRemote &&
      ["bug", "task", "refactor", "change"].some((kind) => r.name === kind + "/" + issue),
  );
  if (holders.length > 1) return unknown("reconcile multiple issue worktrees");
  return request(input, holders[0]?.worktreePath ?? null);
}

function request(input, builderWorktree) {
  const { issue, environmentId, projectId, catalog, generation } = input;
  const profile = input.profile ?? defaultProfile();
  const role = input.role ?? "parent";
  const { providerInstanceId, model, options } = select(resolveRole(profile, role), catalog, true);
  const skill = { parent: "deliver", planning: "spec-session", standard: "make-change" }[role];
  if (!skill) return unknown("choose parent, planning or standard");
  const title = role === "planning" ? "#" + issue : "[Delivery #" + issue + "]";
  return {
    action: "launch",
    builderWorktree,
    fallback: profileOf(profile).fallback ?? null,
    request: {
      environmentId,
      projectId,
      title,
      clientRequestId: revision([environmentId, projectId, issue, generation, role]),
      modelSelection: { instanceId: providerInstanceId, model, options },
      workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      notifyOnCompletion: true,
      message:
        "Run the " +
        skill +
        " skill on #" +
        issue +
        ". Routing profile: " +
        profile +
        (input.unattended ? ". Unattended. Post questions on the issue." : ""),
    },
  };
}

try {
  console.log(JSON.stringify(plan(JSON.parse(readFileSync(0, "utf8")))));
} catch (error) {
  console.log(JSON.stringify(unknown(error.message)));
}
