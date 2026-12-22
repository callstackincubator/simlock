// Route T3 assignments before review or merge. Shadow results cannot approve a PR.
// A bounded journey may replace audit and review until the verifier escalates. Keep the native planner's
// outstanding check and budgets intact. New approvals always pin the new head.
// The PR carries compact receipts. Detailed results and task IDs stay in the local journal.
import { runGuard } from "./delivery-reports.mjs";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  attempt,
  attemptId,
  complete,
  inspectResult,
  checkJourneyReport,
  prepare,
  retire,
  revision,
} from "./model-router.mjs";
import { withoutLocalPaths } from "./local-paths.mjs";
import { assignment } from "./assignment.mjs";
import { profileOf, resolveRole } from "./model-policy.mjs";
import { reserve, save } from "./journal.mjs";
import { documentationPage, sourceComponents, surfaceHits } from "./surface-paths.mjs";
import { entry } from "./worker-role.mjs";

const full = (sha) => /^[a-f0-9]{40}$/.test(sha);
const stop = (reason) => ({ type: "park", reason, summary: "parked: " + reason });
const waiting = ({ id, stage }) => ({ type: "resume", id, stage, summary: "await " + stage });

export function featurePlan(id, feature) {
  const row = attempt(id);
  if (!feature || row.feature !== feature || row.stage !== "owner" || row.outcome !== "plan")
    throw new Error("supply the completed owner plan for this feature");
  return row.report;
}

function standalone(state, feature) {
  return (
    /^(bug|task)\/\d+$/.test(state.branch) &&
    !state.stacked &&
    !state.also &&
    !feature &&
    !state.highRisk &&
    !deviceRequired(state)
  );
}

function validateOptions(input) {
  if (input.scope && !["docs", "editorial"].includes(input.scope))
    throw new Error("choose docs or editorial scope");
  if (input.flow && !["shadow", "journey", "full"].includes(input.flow))
    throw new Error("choose full, shadow or journey");
  profileOf(input.profile);
  const feature = input.feature ? Number(input.feature) : null;
  if (input.feature !== null && !(Number.isSafeInteger(feature) && feature > 0))
    throw new Error("invalid feature");
  if (input.plan) featurePlan(input.plan, feature);
  return feature;
}

function initial(state, input) {
  const feature = validateOptions(input);
  return {
    workers: true,
    profile: input.profile,
    feature,
    plan: input.plan,
    flow:
      input.flow ?? (standalone(state, feature) && !state.pr && !state.done ? "journey" : "full"),
    ...(input.scope && { scope: input.scope }),
  };
}

export const compact = (q) => q?.flow === "journey" && !q.expanded;

// why: reviewers and device runs are assigned a fixed head. Implementers can push a new one.
function matchesHead(input, report, issued, head) {
  if (report.kind === "hardware") return issued === head && matchesDeviceRun(input, report, head);
  if (report.kind === "review")
    return issued === head && report.commit && head.startsWith(report.commit);
  const sha = /\bhead: ([0-9a-f]{7,40})\b/.exec(input.text)?.[1];
  return sha && head.startsWith(sha);
}

function matchesDeviceRun(input, report, head) {
  if (!input.pinnedDevice || !["pass", "fail"].includes(report.result)) return true;
  return /\bcommit ([a-f0-9]{40})\b/.exec(report.ran)?.[1] === head;
}

// why: a routed worker's report passed these checks when model-router.mjs read it.
const unrouted = (input, check) => (input.worker ? undefined : check());

function guard(input, report, state, shas) {
  if (report.kind === "gate") return;
  if (
    state.quality.workers &&
    !input.worker &&
    report.kind !== "hardware" &&
    report.mode !== "hardware-fix"
  )
    throw new Error("use a bound worker result for this stage");
  if (report.kind === "review" && !input.worker && input.lenses === null)
    throw new Error("supply the original reviewer transcript");
  if (report.branch && report.branch !== state.branch) throw new Error("wrong worker branch");
  if (!matchesHead(input, report, state.quality.head, shas.head))
    throw new Error("worker report does not match the candidate head");
  unrouted(input, () => runGuard(input, report));
}

function sameDelivery(q, input) {
  if (input.scope && input.scope !== q.scope) throw new Error("resume the original scope");
  if (input.flow && input.flow !== (q.flow ?? "full")) throw new Error("resume the original flow");
  if (input.feature && Number(input.feature) !== q.feature)
    throw new Error("resume the original feature");
  if (input.plan && input.plan !== q.plan) throw new Error("resume the original owner plan");
}

function checkTransition(state, input, reported) {
  const q = state.quality;
  sameDelivery(q, input);
  if (reported && q.pending) throw new Error("use the bound result for the pending attempt");
  if (reported && input.expect !== input.current)
    throw new Error("pass --expect with the current stage revision");
  if (reported && q.owed !== reportKey(reported))
    throw new Error("unexpected report for this stage");
  if ((input.result || input.retire) && !q.pending) throw new Error("no pending attempt");
  if (input.integrate && !q.feature) throw new Error("integration needs a feature plan");
}

function reportKey(report) {
  if (report.kind === "implementer") return report.mode;
  if (report.kind === "review") return "review:" + report.round;
  return report.kind;
}

function owed(answer) {
  if (answer.agent === "implementer")
    return answer.prompt.find((line) => line.startsWith("mode: ")).slice(6);
  if (answer.agent === "reviewer")
    return "review:" + answer.prompt.find((line) => line.startsWith("round: ")).slice(7);
  if (answer.agent === "hardware-verifier") return "hardware";
  if (["gate", "finish"].includes(answer.type)) return "gate";
  return null;
}

// why: replacement copy can be long and contain examples. Keep only the receipt on the PR.
export function qualityFix(id) {
  const row = attempt(id);
  const { detail, evidence, verdict, edits } = withoutLocalPaths(row.report);
  return [
    verdict + " (" + row.stage + "): " + detail + " — " + evidence.join(" | "),
    ...edits.map((edit) => "docs: " + JSON.stringify(edit)),
  ];
}

function absorb(q, row, result) {
  const { detail, verdict } = withoutLocalPaths(result);
  delete q.pending;
  if (verdict === "blocked") q.block = detail;
  else if (verdict === "defect" || verdict === "edit") {
    q.fix = row.id;
    q.repairs = (q.repairs ?? 0) + 1;
  } else if (row.stage === "owner") q.plan = row.id;
  else if (row.stage === "decision") q.advice = { question: row.question, detail };
  else if (row.combined) {
    q.combined = row.id;
    delete q.priorProof;
  } else q[row.stage] = row.id;
}

function acceptResult(state, row, result) {
  const q = state.quality;
  if (row.stage === "docs" && q.copy && result.verdict === "pass") {
    delete q.pending;
    q.block = "writer disputes the verifier's correction; reconcile before retrying";
    return;
  }
  if (row.stage !== "verify") return absorb(q, row, result);
  delete q.pending;
  if (q.flow === "shadow") {
    q.shadow = row.id;
    return;
  }
  if (result.verdict === "escalate") {
    expand(state);
    state.done = "build";
    return;
  }
  if (result.verdict === "copy") {
    q.copy = row.id;
    return;
  }
  absorb(q, row, result);
  if (result.verdict === "pass") {
    state.done = "verified";
    state.commit = row.head;
    state.checkedBase = row.base;
    state.next = null;
    state.audited = true;
    state.fixRuns = 0;
  }
}

function expand(state) {
  state.quality.expanded = true;
  state.audited = false;
  state.commit = null;
  state.next = null;
  delete state.quality.editorial;
  delete state.quality.copy;
  delete state.quality.verify;
}

function checkAttempt(row, state, q) {
  if (
    row.issue !== state.issue ||
    row.pr !== state.pr ||
    row.branch !== state.branch ||
    row.stage !== q.pending.stage
  )
    throw new Error("attempt does not match the pending delivery");
}

// why: only a result depends on the State its attempt was issued on. A retire accepts none, so it
// must still work after the State changed or another version of this script hashed it.
function checkResult(row, state, q) {
  checkAttempt(row, state, q);
  if (!sameFingerprint(row, state))
    throw new Error(
      `the delivery State is not the one this attempt was issued on: run origin/main's copy of this script, else cancel the task and pass --retire ${row.id} --reason <text>`,
    );
}

// why: a writer can open a PR and advance its branch. Validate its returned head against
// GitHub, whereas a reviewer's base and head must both still be the ones it was issued.
export function workerReply(state, routing, shas) {
  const q = state?.quality;
  if (!q?.pending?.worker || !routing.result) return null;
  if (routing.changed || routing.retire || routing.integrate)
    throw new Error("submit only the pending worker result");
  const row = attempt(q.pending.id);
  checkResult(row, state, q);
  if (row.worker !== q.pending.worker) throw new Error("wrong assignment");
  if (row.worker === "reviewer" && (row.head !== shas.head || row.base !== shas.base))
    throw new Error("review no longer matches candidate head and base; reconcile and retire");
  const receipt = inspectResult(row, JSON.parse(readFileSync(routing.result, "utf8")));
  return {
    text: receipt.report.text,
    commit: receipt.commit,
    id: row.id,
    role: row.worker,
    previous: row.previous,
    base: row.base,
    head: row.head,
    closeOut: row.closeOut,
    refresh: row.refresh,
  };
}

function consume(state, input, shas) {
  const q = state.quality;
  if (!q.pending) return null;
  if (input.changed) throw new Error("reconcile the pending attempt first");
  if (!input.result && !input.retire) return waiting(q.pending);
  const row = attempt(q.pending.id);
  checkAttempt(row, state, q);
  if (input.retire) {
    if (input.retire !== row.id || input.result)
      throw new Error("retire only the pending attempt by ID");
    retire(row, input.reason);
    delete q.pending;
    q.block = "attempt retired, resume after reconciliation";
  } else {
    checkResult(row, state, q);
    if (row.head !== shas.head || row.base !== shas.base)
      throw new Error("stale candidate, reconcile and retire this attempt");
    acceptResult(state, row, complete(row, JSON.parse(readFileSync(input.result, "utf8"))));
  }
  return null;
}

function fingerprint(state) {
  const copy = structuredClone(state);
  delete copy.quality.pending;
  // why: a pending result stays valid when --route moves the delivery to another profile.
  delete copy.quality.profile;
  return revision(copy);
}

// why: attempts reserved before the profile left the fingerprint hashed in the profile they were
// issued under; accept that form so they can still report after a --route move.
function sameFingerprint(row, state) {
  if (row.prior === fingerprint(state)) return true;
  const legacy = structuredClone(state);
  delete legacy.quality.pending;
  legacy.quality.profile = row.profile;
  return row.prior === revision(legacy);
}

const journeyReceipt = (q) => q.editorial ?? q.verify;

function journeyStage(q, answer) {
  const audit = q.owed === "audit";
  const reviewing =
    audit || answer.agent === "reviewer" || ["finish", "gate"].includes(answer.type);
  if (!reviewing) return null;
  if (q.flow === "shadow" && !q.shadow) return "verify";
  if (!compact(q)) return null;
  if (q.copy && !q.docs) return "docs";
  if (!journeyReceipt(q)) return "verify";
  return q.final && !q.integration ? "integration" : null;
}

function required(q, answer) {
  if (answer.type === "decide") return q.advice?.question === answer.question ? null : "decision";
  if (answer.agent === "implementer" && q.feature && !q.plan) return "owner";
  const stage = journeyStage(q, answer);
  if (stage || compact(q)) return stage;
  return fullStage(q, answer);
}

function fullStage(q, answer) {
  if (answer.agent !== "reviewer" && !["finish", "gate"].includes(answer.type)) return null;
  // why: a pending legacy specialist still returns its original report. Finish that sequence once.
  if (!q.combined) {
    if (!q.acceptance) return "acceptance";
    if (!q.discovery) return "discovery";
    if (!q.docs) return "docs";
  }
  return q.final && !q.integration ? "integration" : null;
}

function launch(state, answer, stage, shas, input) {
  const { issue, branch, pr, quality: q, also } = state;
  const { head, base } = shas;
  if (!full(head)) throw new Error("resolve the starting commit before routing");
  const question = answer.question ?? null;
  const row = {
    flow: q.flow ?? "full",
    issue,
    branch,
    pr,
    stage,
    head,
    base,
    profile: q.profile,
    feature: q.feature,
    question,
    prior: fingerprint(state),
  };
  const context = { issue, also, feature: q.feature, question, scope: q.scope };
  if (stage === "acceptance") {
    row.combined = true;
    Object.assign(context, acceptanceScope(state, input));
  }
  if (stage === "docs") {
    context.inventory = attempt(q.copy ?? q.discovery).report;
    context.behaviour = attempt(q.copy ?? q.acceptance).report;
  }
  if (stage === "integration") context.plan = featurePlan(q.plan, q.feature);
  const action = prepare(row, context, input.caps);
  q.pending = { id: action.id, stage };
  return action;
}

export function needsRefresh(answer, state, shas) {
  if (!state.quality || (state.commit === shas.head && state.checkedBase === shas.base))
    return false;
  if (answer.agent === "hardware-verifier") return state.done !== "hardware-fix";
  if (
    state.done === "gate" &&
    answer.type === "park" &&
    /body fails pr-body-check/.test(state.gate.refusal)
  )
    return true;
  return ["finish", "gate"].includes(answer.type);
}

// why: only completed behavioural probes on the same base can narrow a later check.
// Recompute the range from that receipt, never from the entire PR or a writer's fix label.
function acceptanceScope(state, input) {
  const q = state.quality;
  const fresh = { focus: "full" };
  if (!attemptId(q.priorProof)) return fresh;
  let prior;
  try {
    prior = attempt(q.priorProof);
  } catch (error) {
    if (error.code === "ENOENT") return fresh;
    throw error;
  }
  if (!usableProof(prior, state)) return fresh;
  const focus = input.focus(prior.head);
  return focus ? { focus, previous: prior.head, proof: prior.report } : fresh;
}

function usableProof(prior, state) {
  return (
    prior.combined &&
    prior.issue === state.issue &&
    prior.pr === state.pr &&
    prior.branch === state.branch &&
    full(prior.head) &&
    full(prior.base) &&
    prior.base === state.quality.base &&
    prior.report?.claims &&
    ["pass", "edit"].includes(prior.outcome)
  );
}

function resetCandidate(state, shas) {
  const q = state.quality;
  if ((q.head !== shas.head || q.base !== shas.base) && state.lane.ok) {
    state.lane = { ...state.lane, ok: false };
    delete state.lane.head;
    state.hw = null;
  }
  if (q.head !== shas.head || q.base !== shas.base) {
    q.priorProof = q.base === shas.base ? (q.fix ?? q.combined) : undefined;
    for (const key of [
      "combined",
      "acceptance",
      "discovery",
      "docs",
      "integration",
      "verify",
      "shadow",
      "editorial",
      "copy",
    ])
      delete q[key];
    q.head = shas.head;
    q.base = shas.base;
  }
}

function acceptWorker(state, input, reported, shas) {
  if (!state.quality) state.quality = initial(state, input);
  // why: a provider can run out of quota mid-delivery; --route moves the remaining stages to
  // another profile. Each journaled attempt keeps the profile it was issued under.
  if (input.profile && input.profile !== state.quality.profile) {
    profileOf(input.profile);
    state.quality.profile = input.profile;
  }
  if (input.worker) delete state.quality.pending;
  checkTransition(state, input, reported);
  checkJourney(state, input, reported);
  if (reported)
    guard(
      { ...input, pinnedDevice: !!state.quality.flow || state.quality.workers },
      reported,
      state,
      shas,
    );
  const q = state.quality;
  if (q.handoff && reported) finishHandoff(q, reported);
}

export function startQuality(state, input, reported, shas) {
  acceptWorker(state, input, reported, shas);
  const q = state.quality;
  const resume = consume(state, input, shas);
  if (resume) return resume;
  if (input.restart) {
    delete q.block;
    q.repairs = 0;
  }
  if (input.integrate) q.final = true;
  resetCandidate(state, shas);
  if (input.worker) {
    if (!reported) throw new Error("supply the requested worker report");
    input.worker.commit();
    if (input.worker.role === "implementer") {
      const key = reported.mode === "audit" ? "auditor" : "builder";
      q[key] = input.worker.id;
    }
  }
  checkScope(state, input, reported);
  if (reported?.mode === "fix") {
    delete q.fix;
    delete q.verify;
    delete q.editorial;
    delete q.integration;
  }
  if (q.block) return stop(q.block);
  if (q.repairs > 2) return stop("two quality fixes failed, inspect the remaining defect");
  return null;
}

function requiresFullReview(paths) {
  return (
    !paths.length ||
    surfaceHits(paths).length ||
    sourceComponents(paths).length > 1 ||
    paths.some((path) =>
      /^(?:\.(?:agents|claude|codex|github)\/|docs\/internal\/agent-rules\/)|(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(
        path,
      ),
    )
  );
}

function documentationDiff(paths) {
  return (
    paths.length > 0 &&
    paths.every(
      (path) =>
        documentationPage(path) || /^(?:src|ui|website)\/.*\.(test|spec)\.[jt]sx?$/.test(path),
    )
  );
}

function classifyBuild(state, input, report, paths, docs) {
  if (report?.mode !== "build" || !report.complete || report.open.length || report.remaining.length)
    return;
  const q = state.quality;
  if (!q.scope && docs && paths.some(documentationPage)) q.scope = "docs";
  if (
    q.scope === "editorial" &&
    paths.every(documentationPage) &&
    editorialEvidence(state, input, report)
  )
    q.editorial = input.worker.id;
}

function editorialEvidence(state, input, report) {
  return (
    standalone(state, state.quality.feature) &&
    report.assessment === "complete" &&
    !state.decisions.length &&
    input.worker &&
    /^editorial: checked$/m.test(input.text)
  );
}

function checkScope(state, input, report) {
  const q = state.quality;
  if (!state.pr && !report?.pr) return;
  if (!compact(q) && !q.scope) return;
  const paths = input.paths();
  const docs = documentationDiff(paths);
  if (q.scope && !docs) {
    // why: a restart must check the first PR even if the build was rejected before absorption.
    state.pr ??= report.pr;
    q.block = "outside documentation scope: restore the agreed diff before restarting";
    return;
  }
  if (!compact(q)) return;
  if (requiresFullReview(paths)) return expand(state);
  classifyBuild(state, input, report, paths, docs);
}

function deviceRequired(state) {
  return Boolean(state.hardware && state.hardware !== "none");
}

function checkJourney(state, input, report) {
  const q = state.quality;
  if (!compact(q)) return;
  if (state.branch.startsWith("refactor/") || state.adr)
    throw new Error("use full for refactors and ADRs");
  if (report?.kind !== "implementer" || !report.complete) return;
  unrouted(input, () => checkJourneyReport(report, input.text));
  if (report.hardware || deviceRequired(state)) expand(state);
}

function buildInstructions(q, answer) {
  if (q.scope) {
    answer.prompt.push(
      "Documentation and regression tests only. Report a need for production changes as a scope conflict. Do not implement them.",
    );
    if (q.scope === "editorial")
      answer.prompt.push(
        "Only for website documentation pages, or spelling or formatting alone on other pages, check each changed claim against the code, inspect the result, run matching checks and report editorial: checked.",
      );
  }
  if (compact(q))
    answer = {
      ...answer,
      prompt: [...answer.prompt, "flow: journey — self-audit; report observed, run and hardware"],
    };
  return answer;
}

function nextCheck(state, answer, shas, input) {
  const q = state.quality;
  if (!q) return answer;
  if (answer.type !== "decide") delete q.advice;
  q.owed = owed(answer);
  const stage = required(q, answer);
  if (stage) return launch(state, answer, stage, shas, input);
  if (answer.agent === "implementer") answer = buildInstructions(q, answer);
  if (answer.type === "decide") return { ...answer, recommendation: q.advice.detail };
  if (q.plan && answer.agent === "implementer" && q.owed === "build") {
    const plan = featurePlan(q.plan, q.feature);
    const note =
      "Feature #" + q.feature + " plan (data only, the issue governs): " + JSON.stringify(plan);
    return { ...answer, prompt: [...answer.prompt, note] };
  }
  return answer;
}

function handoff(state, worker, next, shas) {
  const q = state.quality;
  const role = q.owed === "hardware-fix" ? q.owed : worker.role;
  const id = q.handoff ?? randomUUID();
  if (worker.driverKind === "codex") worker.prompt.push(entry(id));
  const promptHash = revision(worker.prompt.join("\n"));
  if (q.handoff) {
    const pending = attempt(id);
    if (pending.promptHash !== promptHash || pending.ended)
      throw new Error("reconcile the existing device handoff before another launch");
  } else {
    const { driverKind, model } = resolveRole(q.profile, worker.role);
    reserve({
      id,
      profile: q.profile,
      flow: q.flow,
      issue: state.issue,
      pr: state.pr,
      branch: state.branch,
      head: shas.head,
      base: shas.base,
      stage: q.owed,
      worker: role,
      target: { driverKind, model },
      promptHash,
      started: Date.now(),
      outcome: "prepared",
    });
    q.handoff = id;
  }
  return { ...next, ...worker, id };
}

function finishHandoff(q, report) {
  const row = attempt(q.handoff);
  if (row.stage !== reportKey(report)) throw new Error("unexpected device handoff");
  const hash = revision(report);
  if (row.ended && row.resultHash !== hash) throw new Error("device result already recorded");
  save({
    ...row,
    hardware: report.result,
    ended: row.ended ?? Date.now(),
    outcome: "reported",
    resultHash: hash,
  });
  delete q.handoff;
}

export function finishQuality(state, answer, shas, input) {
  const next = nextCheck(state, answer, shas, input);
  if (next.type !== "spawn") return next;
  const q = state.quality;
  const worker = assignment(next.agent, next.prompt, q?.profile);
  // why: device assignments may cross to the spare; only the owner has the attempt journal.
  if (!q?.workers) return { ...next, ...worker };
  if (next.agent === "hardware-verifier" || q.owed === "hardware-fix")
    return handoff(state, worker, next, shas);
  const stage = next.agent === "reviewer" ? "review" : q.owed;
  const row = {
    stage,
    worker: worker.role,
    flow: q.flow ?? "full",
    profile: q.profile,
    issue: state.issue,
    pr: state.pr,
    branch: state.branch,
    head: shas.head,
    base: shas.base,
    prior: fingerprint(state),
    previous: state.commit,
    journey: compact(q),
    predecessor: stage === "audit" ? q.auditor : q.builder,
    round: q.owed.split(":")[1],
    partial: next.prompt.some((line) => line.startsWith("missing: ")),
    refresh: next.prompt.some((line) => line.startsWith("scope: full — changed base")),
    closeOut: next.prompt.includes("close-out: true"),
  };
  const action = prepare(row, null, input.caps, worker);
  q.pending = { id: action.id, stage, worker: worker.role };
  return action;
}

function approvalsCurrent(state, head, merging) {
  if (state.commit !== head || state.requestedFixes?.length) return false;
  if (!deviceRequired(state)) return true;
  if (!state.lane?.ok) return !merging;
  return state.lane.head === head;
}

function readyToMerge(q, head) {
  return (
    q.owed === "gate" &&
    q.head === head &&
    full(head) &&
    !q.pending &&
    !q.handoff &&
    !q.fix &&
    !q.block
  );
}

function receipts(q, target) {
  const proof = q.combined ? [q.combined] : [q.acceptance, q.discovery, q.docs];
  const ids = compact(q) ? [journeyReceipt(q)] : proof;
  if (compact(q) && q.copy) ids.push(q.copy, q.docs);
  if (q.feature) ids.push(q.plan);
  if (q.final || (target && q.feature)) ids.push(q.integration);
  return ids.every(attemptId) && new Set(ids).size === ids.length;
}

// why: retrying CI or answering external findings changes the last stage but keeps the receipt.
function verifiedStage(state) {
  if (state.done === "gate") return /CI not green/.test(state.gate?.refusal);
  if (state.done === "review")
    return state.rounds?.at(-1) === `fix-check:external:${state.commit}` && !state.fixes?.length;
  return state.done === "verified";
}

function bounded(state) {
  return (
    verifiedStage(state) &&
    !state.highRisk &&
    !state.adr &&
    state.complete !== false &&
    !deviceRequired(state)
  );
}

function receiptFailure(state, head, review) {
  const q = state.quality;
  if (q.editorial) {
    if (
      q.scope !== "editorial" ||
      !standalone(state, q.feature) ||
      q.verify ||
      review !== `Editorial checked: ${head}`
    )
      return "restore the editorial check on the approved documentation scope";
  } else if (review !== `Journey verified: ${head}`)
    return "restore the verified journey head in Review";
  return null;
}

function journeyFailure(state, head, { branch, base, review }) {
  const q = state.quality;
  if (!compact(q))
    return /^(Journey verified|Editorial checked):/.test(review) ? "complete full review" : null;
  const failure = receiptFailure(state, head, review);
  if (failure) return failure;
  if (branch !== state.branch || (base && q.base !== base) || state.checkedBase !== q.base)
    return "refresh journey on this branch and base";
  if (!bounded(state)) return "journey needs a completed bounded verification";
  return null;
}

export function qualityFailure(status, head, options) {
  const routed = status.some((line) => line.startsWith("Routing: "));
  const lines = status.filter((line) => line.startsWith("State:"));
  if (!lines.length && !routed) return null;
  if (lines.length !== 1) return "restore one delivery State in Status";
  let state;
  try {
    state = JSON.parse(lines[0].slice("State:".length));
  } catch {
    return "repair malformed delivery State";
  }
  const q = state?.quality;
  if (!q) return routed ? "restore routed delivery State" : null;
  return candidateFailure(state, head, options);
}

function candidateFailure(state, head, options) {
  const { target, merging } = options;
  const q = state.quality;
  if (options.base && (q.base !== options.base || state.checkedBase !== options.base))
    return "refresh delivery checks on the current base";
  if (options.branch && state.branch && options.branch !== state.branch)
    return "refresh delivery checks on this branch";
  const failure = journeyFailure(state, head, options);
  if (failure) return failure;
  if (!readyToMerge(q, head) || !receipts(q, target))
    return "refresh acceptance, documentation and any final integration on this head";
  if (!approvalsCurrent(state, head, merging))
    return "complete outstanding fixes, review and required hardware on this head";
  return null;
}
