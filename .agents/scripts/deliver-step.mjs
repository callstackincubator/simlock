#!/usr/bin/env node
// `node .agents/scripts/deliver-step.mjs <pr|issue> [--report <file>] [--decision <text>]...`:
// decides a delivery's next stage, so the orchestrator walks no path by hand. Run it once to
// start an issue and once after every stage report.
//
// --flow shadow compares a combined verifier with full checks. --flow journey uses that
// verifier. New standalone T3 bugs and tasks default to journey. Use --flow full for risk.
// --scope docs restricts the diff to documentation and regression tests. --scope editorial
// allows a checked spelling or formatting correction on that exact head to skip verification.
// --claim claims the issue before starting and includes cleanup warnings in the output lines.
// --caps alone selects the machine's T3 profile.
// Offline --shas-file fixtures can supply repeated "path <file>" lines for scope checks.
//   --json             emit one object with the action, original lines, identity and commit pins.
//   --route <profile>  start T3 delivery with a profile from model-routing.json, or move a running
//                      one: later stages use it, journaled attempts keep theirs. Keep --json and
//                      --caps <capabilities.json> on every call. Local reports require
//                      --expect <revision>. A delegate action goes to T3 once, resume
//                      reconciles a previous launch. Bind via model-router.mjs, then use
//                      --result <task_status.json> or --retire <id> --reason <text> after cancellation.
//                      A result needs the State its attempt was issued on, a retire does not.
//   --feature <issue>  plan milestones once. Later tasks reuse --plan <owner attempt ID>.
//   --integrate        require combined proof on the final synced feature head.
//   --report <file>    the report of the stage that just ended: the agent's output file (the
//                      `<output-file>` of its notification, a transcript), the gate's output
//                      file, or a text file holding either. Without it: the first build of an
//                      issue with no PR, else the step the PR's `### Status` names again.
//   --decision <text>  the choice taken on the `decide:` it printed for this report; the next
//                      prompt carries it as a `decision:` line. Repeat it per choice.
//   --restart          the maintainer resolved the park it printed: the budgets that ended it
//                      (fix runs in a row, the gate's red runs and fix, lane failures,
//                      incomplete reviews, builds with no cycle) start again, and the review
//                      gets one more check, never a new cap; an
//                      incomplete review runs again, and a delivery with no PR builds again.
//   --fix <line>       start a fix run with this line now, whatever the path says next (a Done
//                      when line nothing proves, a maintainer's answer, `stack: merge
//                      origin/<parent>` after a sync conflict); the check already owed follows,
//                      else a fix-check. Repeat per line. A resume keeps these requests
//                      until the fix report arrives.
//   --base <branch>    the build starts from this branch, and the PR waits in its feature's
//                      stack instead of the gate. `--stacked` says only the latter.
//   --also <n,n>       more bugs bundled into the PR (coding rule 3).
//   --no-hardware      the slow lane is off for the run.
//   --hardware <lines> the Done when lines the slow lane proves, in place of the audit's
//                      `hardware:` line; `none` when no line is the lane's.
//
// The last five are kept from the call that gives them.
//
// It reads the PR with pr-shas.sh and its CI with ci-triage.mjs, re-runs the failed jobs of a
// run whose failures are all flaky or unknown, keeps what the next step needs in the PR body's
// `### Status` (two lines for a reader, the open Fix and Ledger lines, one `State:` line), and
// prints one answer:
//
//   spawn: general-purpose   then description, role, model, effort and the prompt: start
//                            that agent in the background with exactly these
//   park: <reason>           park the issue
//   decide: <question>       decide it, then run the same command again with --decision
//   finish:                  the review passed: the numbered lines are what is left to run
//   gate: <command>          run the gate again, in the background
//   done: <what merged>
//
// `note:` lines before the answer say what it did or saw (a rerun, an inherited CI failure).
//
// The path it walks (delivery rules 14 to 16, REVIEW.md "Synthesis and convergence"): build,
// again while its report lists `remaining` and built a cycle since the last; audit; review round
// 1; a fix run and the check its `Rerun:` names while a report has Fix lines, up to round 1, round
// 2 and fix-checks, two checks after round 1 in all (round 2 is one of them; four when a review's
// `Risk:` said `high`; one once a `Spec needs` is open). Findings still open at that cap get one
// last fix run and a close-out: a fix-check with `close-out: true`, which the coordinator makes
// alone, with no lens, and which the cap does not count. A finding open at two checks in a row at
// the cap, or anything open after the close-out, parks; the slow lane when the
// audit named `hardware` lines, with a hardware-fix run per lane run that failed on a `reach` or
// `unsorted` Evidence line (only those go to it), six such runs at most, and one fix-check over
// the loop; then the gate. A lane run that failed only on `base`, `flaky` or `load` tests spends
// none of the six: it passes when every Lines entry passed, else the first lane run reruns once in
// full (it ran with --bail=1); a later run, or one with no classed Evidence line, parks. An ADR PR (`feature/<n>-adr*`) starts at round 1. CI
// failures ci-triage calls `reach`, an `unknown` one red at two steps, and `mergeable false` join
// the next fix run, or get one of their own. A check that reports `Assessment: incomplete` runs
// once more: for what it left out (`missing:`) when a lens ran and the head has not moved, else
// whole. A gate that refuses for external findings nobody answered (merge-pr.sh) gets one
// fix-check with `external: true`, whose findings get a fix run and the close-out. A build or audit that stopped unfinished
// with nothing under `open` goes on once. An implementer report that says it is incomplete, a spec
// need, or a build that built no cycle since its last run is a `decide:` otherwise; one that counts
// none built one when it lists fewer lines. It parks on the second such build in a row, a check
// incomplete twice, findings open past the cap, a lane that cannot run or gave up, and at
// the gate: red CI after the one fix run the gate gets (an `unknown` failure first gets one more
// gate run), a conflict after its one fix run, and anything else the gate refuses. A stacked PR
// (`--base`, `--stacked`, or a PR based on a branch other than main) waits in its stack; sent
// back from the stack's gate, it syncs and gates the stack's top PR.
//
// It writes no local path into the PR (delivery rule 12): what it reads from a report, a script or
// the command line passes local-paths.mjs first, so a path inside a checkout is relative to it and
// any other is its file name. The findings file a review reports lies outside the checkout and
// later stages read it, so a copy is kept beside the pending file below, in
// `deliver-step/<pr>-findings.json` of the git directory every worktree of this clone shares.
// The State line holds that name, the prompts and the `review-ledger.mjs` line its full path, and
// the copy is deleted when a gate report says this PR merged (a PR that merged in another's stack
// keeps its copy). A State line that still holds a full path, as older
// versions wrote it, is read the same way, and this run's write cleans it. A findings file that is
// not on this machine is a `note:`, and no prompt names it.
//
// A report counts once per file. The latest can be repeated, an older one is rejected. The
// delivery is the one the command names, never the one a report claims: a report of another
// issue or PR is refused. Before the PR exists, the state is kept in this checkout's git
// directory, under `deliver-step/<issue>.md` (`--state-dir <d>` moves it); it is deleted when the
// PR's Status is first written. A park keeps every flag; `--restart` resets only its budgets. A read
// that fails (the Status, pr-shas.sh, ci-triage.mjs, GitHub) exits 1 and writes nothing.
//
// Offline, for tests and replays: `--status-file <f>` holds the Status text in place of the PR
// body, `--shas-file <f>` and `--triage-file <f>` the two scripts' output, `--branch <kind/n>`
// and `--pr <m>` the branch and its PR; then nothing is read from or written to GitHub. Exits 0 with an answer, 1 when it
// cannot read its inputs, 2 on a usage error. The repo is GH_REPO, else the origin remote's.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { option, repository } from "./cli-args.mjs";
import {
  compact,
  finishQuality,
  needsRefresh,
  qualityFix,
  startQuality,
  workerReply,
} from "./delivery-quality.mjs";
import { defaultProfile } from "./model-policy.mjs";
import { recordStep } from "./journal.mjs";
import { preflightResult, revision } from "./model-router.mjs";
import { projectDirs, reportedPaths, withoutLocalPaths } from "./local-paths.mjs";
import { CLOSE_OUT, EXTERNAL, checkAfterFixes, reviewScope, laterChecks } from "./review-cap.mjs";
import {
  parseReport,
  readReport,
  parseShas,
  parseTriage,
  reportOf,
  issueOf,
} from "./delivery-reports.mjs";
export { parseReport, readReport, parseShas, parseTriage, issueOf };

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE =
  "usage: deliver-step.mjs <pr|issue> [--report <file>] [--decision <text>]... [--fix <line>]... [--base <branch>] [--stacked] [--also <n,n>] [--no-hardware] [--hardware <lines>]";
const LANE_RUNS = 6;
const FIX_RUNS = 2;

const EMPTY = {
  v: 1,
  issue: null,
  branch: null,
  pr: null,
  base: null,
  stacked: false,
  also: null,
  noHardware: false,
  last: null,
  consumed: [],
  done: null,
  mode: null,
  built: 0,
  audited: false,
  adr: false,
  progress: true,
  stuck: 0,
  complete: true,
  assessment: "",
  remaining: [],
  open: [],
  blockers: [],
  hardware: "",
  rounds: [],
  round: null,
  commit: null,
  checkedBase: null,
  reviewBase: null,
  rerun: "none",
  lenses: null,
  incomplete: {},
  partial: null,
  ids: [],
  again: [],
  capFrom: 0,
  oneMore: false,
  lifted: 0,
  highRisk: false,
  specNeeds: [],
  findings: null,
  next: null,
  fixRuns: 0,
  requestedFixes: [],
  lane: { runs: 0, fails: 0, fixes: 0, ok: false, known: [] },
  hw: null,
  gate: { red: 0, fixes: 0, refusal: null, merged: null },
  unknown: [],
  decisions: [],
  fixes: [],
  ledger: [],
};

export function readState(status) {
  const line = /^State: (\{.*\})\s*$/m.exec(status ?? "");
  if (line === null) return null;
  const list = (key) => {
    const lines = status.split("\n");
    const at = lines.indexOf(`${key}:`);
    const end = at === -1 ? -1 : lines.slice(at + 1).findIndex((l) => !l.startsWith("- "));
    return at === -1 ? [] : lines.slice(at + 1, at + 1 + end).map((l) => l.slice(2));
  };
  return {
    ...structuredClone(EMPTY),
    ...JSON.parse(line[1]),
    fixes: list("Fix"),
    ledger: list("Ledger"),
  };
}

function statusText(state, answer) {
  const { fixes, ledger, ...rest } = state;
  const kept = Object.entries(rest).filter(
    ([key, value]) => JSON.stringify(value) !== JSON.stringify(EMPTY[key]),
  );
  const block = (key, items) =>
    items.length === 0 ? [] : [`${key}:`, ...items.map((i) => `- ${i}`)];
  return [
    `Implement: ${implementWord(state)}  Review: ${reviewWord(state)}  Hardware: ${hardwareWord(state)}  Gate: ${gateWord(state, answer)}`,
    `Next: ${answer.summary}`,
    ...optional("Observed", state.observed),
    ...optional("Routing", state.quality?.profile),
    ...block("Fix", fixes),
    ...block("Ledger", ledger),
    `State: ${JSON.stringify(Object.fromEntries(kept))}`,
  ].join("\n");
}

const short = (sha) => (sha ?? "").slice(0, 7);
const implementWord = (s) => (s.pr === null ? "build running" : `${s.mode ?? "build"} done`);

function reviewWord(s) {
  if (s.quality?.editorial) return `editorial at ${short(s.commit)}, checked`;
  if (compact(s.quality) && s.quality.verify) return `journey at ${short(s.commit)}, passed`;
  if (s.round === null) return "not run";
  if (!s.complete && s.done === "review") return `${roundName(s.round)} incomplete`;
  const open = s.fixes.length === 0 ? "passed" : `${s.fixes.length} fixes open`;
  return `${roundName(s.round)} at ${short(s.commit)}, ${open}`;
}

function hardwareWord(s) {
  if (s.hardware === "" || s.hardware === "none") return "n/a";
  if (s.lane.ok) return "pass";
  if (s.quality && !s.hw) return `lines ${s.hardware} not run`;
  return s.lane.runs === 0 ? `lines ${s.hardware} not run` : `${s.hw?.result}, ${s.lane.runs} runs`;
}

function gateWord(s, answer) {
  if (s.gate.merged !== null) return "merged";
  if (s.stacked && answer.type === "finish") return "waiting for the stack";
  return s.gate.red === 0 ? "not run" : `red ${s.gate.red}x`;
}

const roundName = (r) => (r === "fix-check" ? "fix-check" : `round ${r}`);

// why: a build that counts no cycles moved on when it lists fewer lines than its last run did, so
// such runs end.
const fewerRemaining = (state, r) =>
  state.remaining.length === 0 || r.remaining.length < state.remaining.length;

// why: what each mode's report adds to the state beside the fields every report sets.
const BY_MODE = {
  build: (state, r) => {
    const progress = r.observed ? r.observed !== state.observed : buildProgress(state, r);
    return { progress, stuck: progress ? 0 : state.stuck + 1, built: r.built ?? state.built };
  },
  refactor: (state, r) => ({ ...BY_MODE.build(state, r), stuck: 0, audited: true }),
  audit: (state, r) => ({
    audited: true,
    stuck: r.complete ? 0 : (state.mode === "audit" ? state.stuck : 0) + 1,
    hardware: state.hardware === "" ? r.hardware : state.hardware,
  }),
  fix: (state) => ({ fixes: [], requestedFixes: [], fixRuns: state.fixRuns + 1 }),
  "hardware-fix": (state, r) => ({ lane: laneAfterFix(state.lane, r.open) }),
};

// why: a build that is incomplete and lists nothing left gives no sign that it moved on.
const buildProgress = (state, r) => {
  if (r.built !== null) return r.built > state.built;
  return fewerRemaining(state, r) && (r.complete || r.remaining.length > 0);
};

// why: what an incomplete check's lenses found and where, so its second run, or the fix run after a park,
// starts from it. `commit` stays the last complete check's: the next check still covers the delta
// from there.
function leftBy(state, r, lenses) {
  const saw = lenses === null ? r.ledger.length > 0 || r.fixes.length > 0 : lenses > 0;
  return {
    incomplete: { ...state.incomplete, [r.round]: (state.incomplete[r.round] ?? 0) + 1 },
    ...(saw && {
      partial: { commit: r.commit, missing: r.assessment },
      fixes: keptLines(r.fixes, state.fixes),
      ledger: keptLines(r.ledger, state.ledger),
      findings: r.findings ?? state.findings,
    }),
  };
}

// why: a Fix line starts with its finding's id, and some reviewers write several on one line. An
// id a line only mentions is not one it opens.
const FINDING = /(?:^|[.;]\s+)\(?(R\d+)(?::?\s+\(?(spec|code|claims)\b|:)/g;
const found = (line) => [...line.matchAll(FINDING)].map(([, id, role]) => ({ id, role }));
const keptLines = (lines, before) => (lines.length > 0 ? lines : before);
// why: a claims finding open again never parks, so only the others are compared.
const idsOf = (lines) => [
  ...new Set(lines.flatMap((l) => found(l).flatMap((f) => (f.role === "claims" ? [] : [f.id])))),
];

const ABSORB = {
  implementer(state, r) {
    return {
      ...state,
      done: r.mode,
      mode: r.mode,
      issue: r.issue,
      branch: r.branch ?? state.branch,
      pr: r.pr ?? state.pr,
      complete: r.complete,
      assessment: r.assessment.slice(0, 200),
      open: specNeeds(r.open),
      blockers: r.complete
        ? []
        : r.open
            .filter((l) => !/^spec needs:/i.test(l))
            .map((l) => l.slice(0, 160))
            .slice(0, 5),
      remaining: r.remaining,
      ...(r.observed && { observed: r.observed }),
      ...(r.hardware && { hardware: r.hardware }),
      stuck: 0,
      ...BY_MODE[r.mode]?.(state, r),
    };
  },
  review(state, r, lenses, shas) {
    const next = {
      ...state,
      done: "review",
      open: [],
      round: r.round,
      complete: r.complete,
      assessment: r.assessment.slice(0, 200),
      lenses,
      fixRuns: 0,
    };
    if (!r.complete) return { ...next, ...leftBy(state, r, lenses) };
    const commit = state.quality ? shas.head : r.commit;
    const trigger = r.round === "fix-check" ? `:${state.next?.trigger ?? "review"}` : "";
    return {
      ...next,
      rounds: [...state.rounds, `${r.round}${trigger}:${commit}`],
      commit,
      checkedBase: state.reviewBase ?? shas.base,
      rerun: r.rerun,
      // why: one check that saw ownership, destruction or a trust boundary keeps the PR high risk.
      highRisk: state.highRisk || r.highRisk === true,
      fixes: r.fixes,
      ledger: r.ledger,
      ids: idsOf(r.fixes),
      again: idsOf(r.fixes).filter((id) => state.ids.includes(id)),
      incomplete: {},
      partial: null,
      specNeeds: r.specNeeds,
      findings: r.findings ?? state.findings,
      decisions: [],
      next: null,
      // why: fixes a check found after the lane passed may change what a device does.
      lane: { ...state.lane, fixes: 0, ok: state.lane.ok && r.fixes.length === 0 },
    };
  },
  hardware(state, r, lenses, shas) {
    const lane = { ...state.lane };
    const own = r.result === "fail" && laneReach(r).length > 0;
    if (r.result === "pass" || r.result === "fail") lane.runs += 1;
    // why: a run that failed only on tests triage showed are not the PR's spends none of its six.
    if (own) lane.fails += 1;
    if (r.result === "pass" || (r.result === "fail" && !own && allPass(r))) lane.ok = true;
    if (state.quality && lane.ok) lane.head = shas.head;
    return { ...state, done: "hardware", open: [], hw: r, lane };
  },
  gate(state, r) {
    const red = /CI not green/.test(r.refusal ?? "") ? 1 : 0;
    return {
      ...state,
      done: "gate",
      open: [],
      gate: {
        ...state.gate,
        red: state.gate.red + red,
        refusal: r.refusal ?? null,
        merged: r.merged,
      },
    };
  },
};

// why: the verifier starts each Evidence line with the class triage gave it; a line it could
// not sort (`unsorted`) or one with no class may be the PR's, so it goes to the fix run too.
const NOT_THE_PRS = /^(base|flaky|load)\b/;
const laneReach = (hw) =>
  hw.evidence.filter((l) => l.trim() !== "" && !/^none\b/i.test(l) && !NOT_THE_PRS.test(l));
// why: a run stopped by --bail=1 leaves later lines `not covered` or `not run`; only `pass` proves one.
const allPass = (hw) => {
  const entries = hw.lines.split(/,\s*/).filter((e) => e.trim() !== "");
  return (
    entries.length > 0 &&
    entries.every((e) => /\bpass\b/.test(e) && !/\b(fail|not covered|not run)\b/.test(e))
  );
};

function laneAfterFix(lane, open) {
  const known = open.filter((l) => l.startsWith("base fails:")).map((l) => l.slice(11).trim());
  return { ...lane, fixes: lane.fixes + 1, known: [...new Set([...lane.known, ...known])] };
}

const specNeeds = (lines) => lines.filter((l) => /^spec needs:(?!\s*(?:none|n\/a)\b)/i.test(l));
const park = (reason) => ({ type: "park", reason, summary: `parked: ${reason}` });
const decide = (question) => ({ type: "decide", question, summary: `decide: ${question}` });

function ledgerTag(state, stage, round) {
  const role = { review: "reviewer", hardware: "hardware-verifier" }[stage] ?? "implementer";
  return `ledger: pr=${state.pr ?? "-"} issue=${state.issue} stage=${stage} round=${round ?? "-"} role=${role} lens=-`;
}

const shaLines = (shas) => [
  `base-sha: ${shas.base}`,
  `merge-base: ${shas.mergeBase}`,
  `head: ${shas.head}`,
];
const list = (key, items) => (items.length === 0 ? [] : [`${key}:`, ...items.map((i) => `  ${i}`)]);
const optional = (key, value) => (value ? [`${key}: ${value}`] : []);

function identity(state) {
  return [
    `issue: ${state.issue}`,
    `branch: ${state.branch}`,
    ...optional("pr", state.pr),
    ...optional("also", state.also),
  ];
}

const STAGE_NAMES = { build: "implement", refactor: "implement", fix: "implement fix" };

// why: the guard's ledger tag has no `refactor` stage; a refactor is the issue's build.
const stageOf = (mode) => (mode === "refactor" ? "build" : mode);

function pins(state, env, stage) {
  if (stage !== "build") return shaLines(env.shas);
  return state.pr === null ? optional("base", state.base) : [];
}

function implementer(state, env, mode, extra, summary) {
  const stage = stageOf(mode);
  const round = mode === "fix" ? state.round : null;
  const head = [ledgerTag(state, stage, round), ...identity(state), `mode: ${mode}`];
  return {
    type: "spawn",
    agent: "implementer",
    description: `#${state.issue} ${STAGE_NAMES[mode] ?? mode}`,
    prompt: [...head, ...pins(state, env, stage), ...extra],
    summary,
  };
}

function fixRun(state, env, fixes, next) {
  const after =
    next.trigger === CLOSE_OUT
      ? "the close-out"
      : next.round === "1"
        ? "review round 1"
        : roundName(next.round);
  const answer = implementer(
    state,
    env,
    "fix",
    [
      ...optional("previous", state.partial?.commit ?? state.commit),
      ...optional("findings", env.findingsAt(state.findings)),
      ...list("fixes", fixes),
      ...list("resolution-ledger", state.ledger),
    ],
    `implement fix, then ${after}`,
  );
  return { ...answer, state: { next } };
}

function reviewer(state, env, round, trigger) {
  const later = round !== "1";
  const carries = later || state.partial !== null;
  return {
    type: "spawn",
    agent: "reviewer",
    description: `#${state.issue} review ${round === "fix-check" ? round : `r${round}`}`,
    prompt: [
      ledgerTag(state, "review", round),
      ...identity(state),
      `round: ${round}`,
      ...shaLines(env.shas),
      ...reviewScope(state, env, round, trigger),
      ...(carries ? optional("findings", env.findingsAt(state.findings)) : []),
      ...(carries ? list("resolution-ledger", state.ledger) : []),
    ],
    summary: `review ${roundName(round)}`,
    state: { next: later ? { round, trigger } : null, reviewBase: env.shas.base },
  };
}

function verifier(state) {
  return {
    type: "spawn",
    agent: "hardware-verifier",
    description: `#${state.issue} hardware`,
    prompt: [
      ledgerTag(state, "hardware", null),
      `pr: ${state.pr}`,
      `branch: ${state.branch}`,
      ...optional("head", state.quality?.head),
      `lines: ${state.hardware}`,
      `attempt: ${state.lane.runs + 1}`,
      ...list("known", state.lane.known),
    ],
    summary: `hardware, lane run ${state.lane.runs + 1}`,
  };
}

// why: a stacked PR merges with the whole stack, through the gate on its top PR (rule 15).
function gateLines(state, env) {
  if (!state.stacked) return [`.agents/scripts/merge-pr.sh ${state.pr}`];
  const top = env.shas.top ?? state.pr;
  return [`.agents/scripts/stack-sync.sh ${top}`, `.agents/scripts/merge-pr.sh ${top}`];
}

function ledgerLine(state, env) {
  const findings = env.findingsAt(state.findings) ?? "<file>";
  const rounds = state.rounds.map((r) => `--round ${r}`).join(" ");
  const skipped = state.adr
    ? " --skipped code,claims"
    : state.branch?.startsWith("refactor/")
      ? " --skipped spec"
      : "";
  const routed = state.quality?.workers ? " --routed" : "";
  return `node .agents/scripts/review-ledger.mjs ${state.pr} --issue ${state.issue} --findings ${/\s/.test(findings) ? `"${findings}"` : findings} ${rounds}${skipped}${routed}`;
}

function finish(state, env, hold) {
  const editorial = state.quality?.editorial;
  const receipt = editorial ? "Editorial checked" : "Journey verified";
  const preflight = editorial
    ? `node .agents/scripts/pr-body-check.mjs ${state.pr} --merge-target && `
    : "";
  const commands = [
    "tick every Done when line in the PR body",
    compact(state.quality)
      ? `set ## Review to two lines: ${receipt}: ${state.commit}\nAssessment: complete`
      : ledgerLine(state, env),
    `${preflight}gh pr ready ${state.pr}`,
  ];
  // why: a stacked PR that was never at the gate joins its stack; one sent back from the
  // stack's gate goes through it again.
  const waits = state.stacked && state.gate.refusal === null;
  if (hold !== undefined) commands.push(`gh pr edit ${state.pr} --add-label needs-hardware`);
  else if (waits) commands.push("the PR waits in its feature's stack: no gate");
  else commands.push(...gateLines(state, env));
  const then = hold === undefined ? (waits ? "the stack" : "the gate") : "park";
  return { type: "finish", commands, park: hold, summary: `finish the PR body, then ${then}` };
}

// why: what CI and GitHub ask of the next fix run, beside the review's findings.
function ciFixes(state, env, everyUnknown = false) {
  const tests = env.triage.unknown.filter((l) => !l.startsWith("  "));
  const twice = tests.filter((l) => everyUnknown || state.unknown.includes(l));
  const reach = [...env.triage.reach, ...twice].map((l) => `ci: ${l}`);
  const merge = env.shas.mergeable === "false" ? [`stack: merge origin/${env.shas.baseRef}`] : [];
  return { lines: [...reach, ...merge], trigger: reach.length > 0 ? "ci" : "merge" };
}

function afterReviewPass(state, env) {
  const ci = ciFixes(state, env);
  if (ci.lines.length > 0)
    return fixRun(state, env, ci.lines, { round: "fix-check", trigger: ci.trigger });
  if (state.hardware === "" || state.hardware === "none" || state.lane.ok)
    return finish(state, env);
  if (state.noHardware) return finish(state, env, "needs-hardware: the run has the slow lane off");
  return verifier(state);
}

// why: a fix run nobody planned here (a resumed PR) is checked as its last review would ask.
function checkOwed(state, trigger = "review") {
  if (state.next !== null) return state.next;
  if (state.commit === null) return { round: "1", trigger };
  return { round: checkAfterFixes(state).round ?? "fix-check", trigger };
}

function afterIncompleteReview(state, env) {
  if (state.incomplete[state.round] === 1) {
    const answer = reviewer(state, env, state.round, state.next?.trigger ?? "review");
    return { ...answer, summary: `${answer.summary} again: the first run was incomplete` };
  }
  return park(`review ${roundName(state.round)} is incomplete: ${state.assessment}`);
}

// why: a spec need stops the path until the orchestrator decides; its choice is then built.
function undecided(state) {
  if (stuckTwice(state)) return null;
  const needs = specNeeds(state.open);
  return needs.length > 0 && state.decisions.length === 0 ? decide(needs.join("; ")) : null;
}

// why: an implementer that says its work is incomplete has blockers a person or the orchestrator
// weighs; the path goes on only on a decision.
function unfinished(state) {
  if (state.complete || state.decisions.length > 0) return null;
  const blockers =
    state.blockers.length === 0 ? "" : ` Its open lines: ${state.blockers.join(" | ")}`;
  return decide(
    `the ${state.mode} reports ${state.assessment}.${blockers} Go on with --decision, or park`,
  );
}

// why: a worker that stopped with nothing open has only more of the same work left, so nobody
// weighs it. Once: a second such report in a row is a decision, or a park.
const carriesOn = (state) =>
  !state.complete &&
  state.stuck < 2 &&
  state.decisions.length === 0 &&
  state.blockers.length === 0 &&
  state.open.length === 0;
const leftOver = (state) =>
  state.remaining.length === 0 && carriesOn(state)
    ? [state.assessment.replace(/^incomplete\s*[—:-]*\s*/, "") || "the rest of the assignment"]
    : state.remaining;

// why: a choice taken on a spec need is a line somebody builds before the next check.
const decided = (state, needs = state.open) =>
  state.decisions.length === 0 ? [] : needs.map((n) => n.replace(/^spec needs:\s*/i, "spec: "));

const stuckTwice = (state) => state.stuck > 1 && state.remaining.length > 0;

// why: a Tests line nothing can build is a spec gap, and the orchestrator closes those; a build
// that stands still with the choice taken is not one it can close.
function noCycle(state, remaining) {
  const what = `the build built no cycle since its last run: ${state.assessment}`;
  if (stuckTwice(state)) return park(what);
  return decide(
    `${what}. Its remaining lines: ${remaining.join(" | ")}. Choose how each is proven with --decision, or park`,
  );
}

const PLAN = {
  verified: afterReviewPass,
  start(state, env) {
    if (state.adr) return reviewer(state, env, "1", "review");
    const mode = state.branch.startsWith("refactor/") ? "refactor" : "build";
    return implementer(state, env, mode, [], "implement");
  },
  build(state, env) {
    const remaining = [...leftOver(state), ...decided(state)];
    const stands = !state.progress && !carriesOn(state) && state.decisions.length === 0;
    if (remaining.length > 0 && stands) return noCycle(state, remaining);
    if (remaining.length > 0) {
      const extra = list("remaining", remaining);
      return implementer(state, env, "build", extra, "implement, the remaining Tests lines");
    }
    if (state.pr === null) return park("the build reported no PR");
    if (compact(state.quality) && state.quality.editorial) {
      state.done = "verified";
      state.audited = true;
      state.commit = env.shas.head;
      state.checkedBase = env.shas.base;
      return afterReviewPass(state, env);
    }
    return unfinished(state) ?? implementer(state, env, "audit", [], "audit, then review round 1");
  },
  refactor(state, env) {
    if (state.pr === null) return park("the refactor reported no PR");
    return unfinished(state) ?? PLAN.audit(state, env);
  },
  audit(state, env) {
    if (carriesOn(state)) {
      const extra = list("remaining", leftOver(state));
      return implementer(state, env, "audit", extra, "audit, the rest of it");
    }
    const stop = unfinished(state);
    if (stop !== null) return stop;
    const fixes = [...decided(state), ...ciFixes(state, env).lines];
    if (fixes.length > 0) return fixRun(state, env, fixes, { round: "1", trigger: "review" });
    return reviewer(state, env, "1", "review");
  },
  fix(state, env) {
    const stop = unfinished(state);
    if (stop !== null) return stop;
    // why: a fix run that came before the audit (a stack merge, a CI line) does not replace it.
    if (!state.audited) return implementer(state, env, "audit", [], "audit, then review round 1");
    const next = checkOwed(state);
    const fixes = [...decided(state), ...ciFixes(state, env).lines];
    if (fixes.length === 0) return reviewer(state, env, next.round, next.trigger);
    if (state.fixRuns < FIX_RUNS || decided(state).length > 0)
      return fixRun(state, env, fixes, next);
    return park(`CI is red after ${state.fixRuns} fix runs in a row: ${fixes.join("; ")}`);
  },
  "hardware-fix"(state, env) {
    const stop = unfinished(state);
    if (stop !== null) return stop;
    const fixes = decided(state);
    if (fixes.length === 0) return verifier(state);
    const extra = [...optional("previous", state.commit), ...list("fixes", fixes)];
    return implementer(state, env, "hardware-fix", extra, "hardware-fix, then the lane again");
  },
  review(state, env) {
    if (!state.complete) return afterIncompleteReview(state, env);
    if (state.specNeeds.length > 0 && state.decisions.length === 0)
      return decide(state.specNeeds.join("; "));
    const open = [...state.fixes, ...decided(state, state.specNeeds)];
    if (open.length === 0) return afterReviewPass(state, env);
    const next = checkAfterFixes(state);
    if (next.park !== undefined) return park(next.park);
    const fixes = [...open, ...ciFixes(state, env).lines];
    return fixRun(state, env, fixes, next);
  },
  hardware(state, env) {
    const hw = state.hw;
    if (!hw) return afterReviewPass(state, env);
    if (hw.result === "busy" || hw.result === "unavailable")
      return finish(state, env, `needs-hardware: the lane is ${hw.result} ${hw.detail}`.trim());
    if (hw.result === "fail" && laneReach(hw).length > 0) return afterLaneFail(state, env);
    if (hw.result === "fail" && !allPass(hw)) return afterOthersFail(state);
    if (/not covered/.test(hw.lines) && state.lane.known.length > 0)
      return park(`a Done when line is unproven, its test fails without the PR: ${hw.lines}`);
    if (state.lane.fixes === 0) return finish(state, env);
    const ci = ciFixes(state, env).lines;
    if (ci.length > 0) return fixRun(state, env, ci, { round: "fix-check", trigger: "hardware" });
    return reviewer(state, env, "fix-check", "hardware");
  },
  gate(state, env) {
    if (state.gate.merged !== null)
      return { type: "done", text: state.gate.merged, summary: "nothing" };
    const refusal = state.gate.refusal ?? "the gate printed no result";
    if (/CI not green/.test(refusal)) return afterRedGate(state, env, refusal);
    if (/nobody answered/.test(refusal) && (state.gate.external ?? 0) === 0) {
      const answer = reviewer(state, env, "fix-check", EXTERNAL);
      const gate = { ...state.gate, external: 1 };
      return { ...answer, state: { ...answer.state, gate }, summary: "the external findings" };
    }
    if (/not mergeable/.test(refusal) && state.gate.fixes === 0)
      return gateFix(state, env, [`stack: merge origin/${env.shas.baseRef}`], "merge");
    return park(refusal);
  },
};

// why: the first lane run stops at its first failure (--bail=1), so a failure that is not the
// PR's may hide the lines after it: that run reruns once in full; a later run, or one with no
// classed Evidence line, parks.
function afterOthersFail(state) {
  const hw = state.hw;
  const classes = [...new Set(hw.evidence.map((l) => NOT_THE_PRS.exec(l)?.[1]).filter(Boolean))];
  if (classes.length === 0)
    return park(`the lane run failed with no Evidence line to sort: ${hw.lines}`);
  if (state.lane.runs === 1)
    return { ...verifier(state), summary: "the lane again in full: its failures are not the PR's" };
  return park(
    `a Done when line is unproven, its failing tests are not the PR's (${classes.join(", ")}): ${hw.lines}`,
  );
}

function afterLaneFail(state, env) {
  if (state.lane.fails >= LANE_RUNS) return park(`the slow lane failed ${state.lane.fails} times`);
  const fixes = [...laneReach(state.hw), `load: ${state.hw.ran}`];
  const extra = [...optional("previous", state.commit), ...list("fixes", fixes)];
  return implementer(state, env, "hardware-fix", extra, "hardware-fix, then the lane again");
}

function gateFix(state, env, fixes, trigger) {
  const answer = fixRun(state, env, fixes, { round: "fix-check", trigger });
  const gate = { ...state.gate, fixes: state.gate.fixes + 1 };
  return { ...answer, state: { ...answer.state, gate } };
}

// why: the gate re-runs flaky jobs itself; red once more, an unknown failure is red twice. One
// fix run answers a red gate, and red after it parks.
function afterRedGate(state, env, refusal) {
  if (state.gate.fixes > 0) return park(refusal);
  const again = state.gate.red > 1;
  const ci = ciFixes(state, env, again);
  if (ci.lines.length > 0) return gateFix(state, env, ci.lines, ci.trigger);
  if (again) return gateFix(state, env, [`ci: ${refusal}`], "ci");
  const command = gateLines(state, env).at(-1);
  return { type: "gate", command, summary: "the gate again" };
}

// why: a park the maintainer resolved starts the budgets that ended it again: the fix runs in a
// row, the gate's red runs and fix, the lane's failures, the incomplete reviews, the builds with
// no cycle. The review gets one more check, not a new cap: twelve checks on one PR came from a
// cap each restart started again.
function restarted(state) {
  return {
    ...state,
    fixRuns: 0,
    progress: true,
    stuck: 0,
    incomplete: {},
    capFrom: laterChecks(state),
    oneMore: true,
    lifted: state.rounds.length,
    gate: { ...state.gate, red: 0, fixes: 0, external: 0 },
    lane: { ...state.lane, fails: 0 },
  };
}

// why: restarted before its PR exists, the delivery builds again with its flags; restarted on an
// incomplete review, the review runs again.
function again(state, env, restart) {
  if (!restart) return null;
  if (state.pr === null) return PLAN.start(state, env);
  if (state.done !== "review" || state.complete) return null;
  return reviewer(state, env, state.round, state.next?.trigger ?? "review");
}

const noPath = (state) => park(`no path from a \`mode: ${state.done}\` report`);

// why: a fix run the orchestrator asks for itself (a Done when line unproven, a maintainer's
// answer, a stack conflict) is checked like any other, never by a lighter check than the one
// already owed, and by round 1 while no commit has been reviewed whole.
function askedFixRun(state, env, fixes) {
  const trigger = fixes.every((f) => f.startsWith("stack:")) ? "merge" : "review";
  return fixRun(state, env, fixes, checkOwed(state, trigger));
}

// why: one step: fold the report in, unless this report was folded in already, then plan.
const testsOf = (lines) => lines.filter((l) => !l.startsWith("  "));
function isNew(report, digest, before) {
  if (report === null || digest === before.last) return false;
  if (before.consumed.includes(digest))
    throw new Error("report already consumed, resume without --report");
  return true;
}
const digestOf = (source) =>
  createHash("sha1")
    .update(source ?? `${Date.now()}:${Math.random()}`)
    .digest("hex")
    .slice(0, 12);
const planned = (state, env, restart) =>
  undecided(state) ??
  again(state, env, restart) ??
  (PLAN[state.done ?? "start"] ?? noPath)(state, env);

// why: what a State line holds in place of a path: `deliver-step/` is the folder the copy lies in.
const KEPT = /^deliver-step\/\d+-findings\.json$/;
const keptName = (pr) => `deliver-step/${pr}-findings.json`;
// why: stands for the file of the report at hand until the step says whether the state takes it; an
// incomplete check no lens ran for leaves the earlier file in place.
const REPORTED = "reported";

const onDisk = (reported) =>
  reportedPaths(reported).find((f) => statSync(f, { throwIfNoEntry: false })?.isFile()) ?? null;
// why: a check that found nothing may say `n/a` or `not written`, which names no file.
const namesFile = (reported) => /^\S*(?:\.\w+|[\\/]\S*[\\/]\S*)(?:\s|[`'"]|$)/.test(reported);

// why: the copy is made when the Status is written (`write`), so a step that fails changes nothing;
// until then `from` is the file it will hold.
function adopted(holder, name) {
  const reported = holder?.findings ?? null;
  if (reported === null || KEPT.test(reported)) return { holder, from: null, lost: null };
  const from = onDisk(reported);
  return {
    holder: { ...holder, findings: from === null ? null : name },
    from,
    lost: from === null && namesFile(reported) ? reported : null,
  };
}

// why: Git Bash, which runs the printed commands on Windows, takes a backslash as an escape.
function keptFile(store, name) {
  const path = join(store, basename(name));
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

// why: a push or stack sync can move an already approved PR without a fix report.
// Keep the previous commit as the starting point for the outstanding review.
function nextAction(state, env, restart) {
  const requested = state.quality?.fix ? qualityFix(state.quality.fix) : [];
  requested.push(...state.requestedFixes);
  if (requested.length) return askedFixRun(state, env, requested);
  const answer = planned(state, env, restart);
  if (!needsRefresh(answer, state, env.shas)) return answer;
  return reviewer(state, env, state.commit ? "fix-check" : "1", "merge");
}

// why: a report is the same one again only when it comes from the same file (an agent's output
// file, a gate run's output file): two runs that print the same text are two reports.
export function step(before, input) {
  const { report, source, lenses = null, decisions = [], fixes = [], restart = false, env } = input;
  const start = restart ? restarted(before) : before;
  const digest = report === null ? null : digestOf(source);
  const fresh = isNew(report, digest, before);
  const state = fresh
    ? {
        ...ABSORB[report.kind](start, report, lenses, env.shas),
        last: digest,
        consumed: [...start.consumed, ...[start.last].filter(Boolean)],
        decisions,
      }
    : { ...start, decisions: [...start.decisions, ...decisions] };
  state.requestedFixes = [...new Set([...state.requestedFixes, ...fixes])];
  const answer = nextAction(state, env, restart);
  const reran = fresh && env.triage.stale === null ? testsOf(env.triage.unknown) : [];
  const { state: patch = {}, ...rest } = withDecisions(answer, state.decisions);
  return {
    state: { ...state, ...patch, unknown: [...new Set([...state.unknown, ...reran])] },
    answer: rest,
  };
}

// why: a choice the orchestrator took is spec for the stage that starts next (delivery rule 3).
function withDecisions(answer, decisions) {
  if (answer.type !== "spawn" || decisions.length === 0) return answer;
  const stage = answer.prompt.findIndex((l) => /^(?:mode|round): /.test(l));
  const at = stage === -1 ? answer.prompt.findIndex((l) => l.startsWith("branch: ")) : stage;
  const lines = decisions.map((d) => `decision: ${d}`);
  const prompt = [...answer.prompt.slice(0, at + 1), ...lines, ...answer.prompt.slice(at + 1)];
  return { ...answer, prompt };
}

export function render(answer) {
  if (["delegate", "resume"].includes(answer.type))
    return [answer.type + ": " + answer.stage + " " + answer.id];
  if (answer.type === "spawn")
    return [
      `spawn: ${answer.agent}`,
      `description: ${answer.description}`,
      `role: ${answer.role}`,
      `profile: ${answer.profile}`,
      `provider: ${answer.driverKind}`,
      `model: ${answer.model}`,
      `effort: ${answer.effort}`,
      "prompt:",
      ...answer.prompt,
    ];
  if (answer.type === "finish") {
    const lines = ["finish:", ...answer.commands.map((c, i) => `${i + 1}. ${c}`)];
    return answer.park === undefined ? lines : [...lines, `park: ${answer.park}`];
  }
  if (answer.type === "gate") return [`gate: ${answer.command}`];
  if (answer.type === "done") return [`done: ${answer.text}`];
  return [`${answer.type}: ${answer.reason ?? answer.question}`];
}

function fail(message, code = 1) {
  console.error(`deliver-step: ${message}`);
  process.exit(code);
}

function run(cmd, args) {
  const out = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

const node = (script, ...args) => run(process.execPath, [join(HERE, script), ...args]);

// why: a script that failed prints a stack; the line a person acts on is its own message.
function said(stderr) {
  const lines = stderr.split("\n").map((l) => l.trim());
  const own = lines.find((l) => /^(?:HTTP \d|gh: |[\w-]+\.mjs: )/.test(l));
  return own ?? lines.find((l) => l !== "") ?? "no message";
}

export function newState(fields) {
  return { ...structuredClone(EMPTY), ...fields };
}

// why: the delivery is the one the command names (its branch, from GitHub or `--branch`) or the
// one its stored state names; never the one the report under check claims to be.
function stateFrom(input, report) {
  const pr = input.pr ?? null;
  const stored = readState(input.status ?? "");
  if (stored !== null) return { ...stored, ...input.flags };
  const branch = input.branch ?? null;
  if (branch === null) throw new Error("no branch for this delivery: pass --branch <kind/n>");
  const adr = /^feature\/\d+-adr/.test(branch);
  if (report === null && pr !== null && !adr)
    throw new Error(`#${pr} has no State line in its ### Status: pass the last report`);
  const issue = issueOf(branch) || Number(input.n);
  // why: an ADR PR has no audit; its review fix runs go straight to their check.
  const fresh = newState({ issue, branch, pr, adr, stacked: adr, audited: adr });
  return { ...fresh, ...input.flags };
}

// why: an output file of another task's agent must not move this delivery or its PR's Status.
function owned(state, report) {
  if (report === null || report.kind === "gate") return;
  const issue = report.issue ?? state.issue;
  const pr = report.pr ?? state.pr;
  if (issue === state.issue && (state.pr === null || pr === state.pr)) return;
  throw new Error(
    `the report is #${issue}'s (PR #${pr ?? "none"}), not #${state.issue}'s (PR #${state.pr ?? "none"}): pass this issue's own report`,
  );
}

function notesFor(env, pr) {
  if (env.triage.inherited.length === 0) return [];
  return [
    `note: CI fails as on the base branch: run .agents/scripts/stack-sync.sh ${env.shas.top ?? pr}`,
  ];
}

// why: the findings file through one step: `state` and `report` with a name in place of a path, `at`
// the path a prompt gives for a name, and `settled` what the planned state leaves to copy or to miss.
function findingsOf(stored, report, store) {
  const kept = keptName(stored.pr ?? report?.pr);
  const path = keptFile(store, kept);
  const old = adopted(stored, kept);
  const now = adopted(report, REPORTED);
  const there = old.from !== null || existsSync(path);
  return {
    state: old.holder,
    report: now.holder,
    at: (name) => (name === REPORTED || (name !== null && there) ? path : null),
    settled(state) {
      if (state.findings === REPORTED)
        return {
          state: { ...state, findings: kept },
          copy: { from: now.from, to: path },
          lost: null,
        };
      const holds = state.findings !== null;
      const copy = holds && old.from !== null ? { from: old.from, to: path } : null;
      const missing = holds && !there ? state.findings : null;
      return { state, copy, lost: now.lost ?? old.lost ?? missing };
    },
  };
}

// why: everything between the reading and the writing: the Status text, the report file's text
// and the two scripts' output in, the answer's lines and the new Status text out.
export function answerTo(input) {
  const { report: reported, lenses } = reportOf(input.raw ?? null);
  const stored = stateFrom(input, reported);
  owned(stored, reported);
  const { source = null, decisions = [], fixes = [], restart = false } = input;
  const fresh = isNew(reported, digestOf(source), stored);
  const findings = findingsOf(stored, fresh ? reported : null, input.store);
  const clean = (value) => withoutLocalPaths(value, input.projects ?? projectDirs());
  const triage = parseTriage(clean(input.triage ?? ""));
  const env = { shas: parseShas(input.shas ?? ""), triage, findingsAt: findings.at };
  readable(reported?.pr ?? stored.pr, env.shas);
  const current = stacking(clean(findings.state), env);
  const routing = input.routing;
  const held = routedHold(current, routing, findings.report, env.shas, {
    lenses,
    source,
    raw: input.raw,
  });
  const { state: after, answer: native } = held
    ? { state: current, answer: held }
    : step(current, {
        report: clean(findings.report),
        source,
        lenses,
        decisions: clean(decisions),
        fixes: clean(fixes),
        restart,
        env,
      });
  const { state, copy, lost } = findings.settled(after);
  const answer = held ?? finishQuality(state, native, env.shas, routing);
  const merged = answer.type === "done";
  return {
    pr: state.pr,
    issue: state.issue,
    action: answer,
    branch: state.branch,
    shas: env.shas,
    lines: [...lostNote(merged ? null : lost), ...notesFor(env, state.pr), ...render(answer)],
    status: statusText(state, answer),
    copy,
    merged,
  };
}

function routedHold(state, routing, report, shas, details) {
  if (!routing) return null;
  const { lenses, source, raw } = details;
  const text = raw ? readReport(raw).text : "";
  return startQuality(state, { ...routing, lenses, source, text }, report, shas);
}

const lostNote = (lost) =>
  lost === null
    ? []
    : [
        `note: no findings file at ${lost}; where a command says <file>, write one from the Ledger lines (REVIEW.md, "Measurement")`,
      ];

function readable(pr, shas) {
  if (pr !== null && [shas.base, shas.head].includes("unknown"))
    throw new Error(`pr-shas.sh could not read #${pr}'s commits: run this again`);
}

// why: a PR based on a branch other than main sits in a stack, whatever the flags said.
function stacking(state, env) {
  const stacked = !["main", "unknown"].includes(env.shas.baseRef);
  return stacked && !state.stacked ? { ...state, stacked: true } : state;
}

function github(n) {
  const nwo = repository();
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", "-X", "GET", `repos/${nwo}/${path}`], { encoding: "utf8" }),
    );
  const issue = api(`issues/${n}`);
  if (issue.pull_request !== undefined)
    return { pr: Number(n), branch: api(`pulls/${n}`).head.ref, body: issue.body ?? "" };
  const kind = issue.labels.map((l) => /^(bug|task|refactor):/.exec(l.name)?.[1]).find(Boolean);
  if (kind === undefined) fail(`#${n} has no bug:, task: or refactor: label, so no branch`);
  const branch = `${kind}/${n}`;
  const open = api(`pulls?head=${nwo.split("/")[0]}:${branch}&state=open`);
  return { pr: open[0]?.number ?? null, branch, body: open[0]?.body ?? "" };
}

// why: before the PR exists nothing holds these, so a flag given on any call is taken.
function flags() {
  const base = option("--base");
  const given = {
    base,
    stacked: base !== null || process.argv.includes("--stacked") || null,
    also: option("--also"),
    noHardware: process.argv.includes("--no-hardware") || null,
    hardware: option("--hardware"),
  };
  return Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null));
}

// why: sh scripts start through Git Bash on Windows, which has no shebang.
function prShas(pr) {
  const script = join(HERE, "pr-shas.sh");
  const args = process.platform === "win32" ? ["bash", [script, pr]] : [script, [pr]];
  return run(...args).stdout;
}

const fromFile = (name) => {
  const file = option(name);
  return file !== null && existsSync(file) ? readFileSync(file, "utf8") : null;
};

// why: before an issue has a PR its state has no Status to live in; this checkout keeps it.
function pendingFile(issue) {
  const dir = option("--state-dir");
  if (dir !== null) return resolve(dir, `${issue}.md`);
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" });
  return resolve(common.trim(), "deliver-step", `${issue}.md`);
}

// why: a section that is not there is a PR no step has run on; any other failure is no answer.
// `body` is what this step already read of the PR; the write reads it again before it changes it.
function prStatus(pr, body) {
  const dir = mkdtempSync(join(tmpdir(), "deliver-step-"));
  const file = join(dir, "body.md");
  if (body !== null) writeFileSync(file, body);
  const from = body === null ? [] : ["--body-file", file];
  const out = node("issue-body.mjs", String(pr), "--pr", ...from, "get-section", "### Status");
  rmSync(dir, { recursive: true, force: true });
  if (out.status === 0) return out.stdout;
  if (/no section headed/.test(out.stderr)) return "";
  return fail(`could not read #${pr}'s ### Status: ${said(out.stderr)}; run this again`);
}

// why: triage sorts failures of the head, and what it says of an older commit nobody acts on. So
// while no check of the head failed it has nothing to add, and costs half a dozen requests.
// Exit 3 is a stale answer ci-triage still prints; any other failure is no answer.
function ciTriage(pr, shas) {
  if (/^failed 0$/m.test(shas)) return "none\n";
  const out = node("ci-triage.mjs", String(pr));
  if (out.status === 0 || out.status === 3) return out.stdout;
  return fail(`ci-triage.mjs ${pr} failed: ${said(out.stderr)}; run this again`);
}

// why: offline, the PR's Status and the two scripts' output are files; the rest is the same.
const SOURCES = {
  offline: {
    where: () => ({ branch: option("--branch"), pr: Number(option("--pr")) || null }),
    status: () => fromFile("--status-file") ?? "",
    shas: () => fromFile("--shas-file"),
    triage: () => fromFile("--triage-file"),
  },
  github: {
    where: github,
    status: prStatus,
    shas: (pr) => prShas(String(pr)),
    triage: ciTriage,
  },
};
const inputsFrom = () => SOURCES[option("--status-file") === null ? "github" : "offline"];

// why: the times a step spends on GitHub go to timings.jsonl beside the attempts, which
// `model-router.mjs metrics <issue>` prints, so a slow step is measured and not guessed at.
const spent = {};
function timed(name, work) {
  const start = performance.now();
  try {
    return work();
  } finally {
    spent[name] = Math.round(performance.now() - start);
  }
}

function read(n, raw) {
  const from = inputsFrom();
  const where = timed("where", () => from.where(n));
  const issue = issueOf(where.branch) || Number(n);
  lock(issue);
  const reported = raw === null ? null : parseReport(readReport(raw).text);
  const pending = existsSync(pendingFile(issue)) ? readFileSync(pendingFile(issue), "utf8") : "";
  const pr = where.pr ?? (reported?.issue === issue ? reported.pr : null);
  const found = { branch: where.branch, pr, published: null };
  if (pr === null) return { ...found, status: pending, shas: "", triage: "" };
  const status = timed("status", () => from.status(pr, where.pr === null ? null : where.body));
  const shas = timed("shas", () => from.shas(pr));
  return {
    ...found,
    published: status.trim(),
    status: readState(status) === null ? pending : status,
    shas,
    triage: timed("triage", () => from.triage(pr, shas)),
  };
}

function rerunJobs(triage) {
  return parseTriage(triage ?? "").reruns.map((id) => {
    const done = run("gh", ["run", "rerun", id, "--failed"]).status === 0;
    return `note: ${done ? "re-ran" : "could not re-run"} the failed jobs of run ${id}`;
  });
}

// why: the state lives in the PR's Status once the PR exists, in this checkout's pending file
// before; a park keeps it, so a restart still knows the delivery's flags.
function write(out, published) {
  const pending = pendingFile(out.issue);
  keepFindings(out);
  if (out.pr === null) {
    mkdirSync(dirname(pending), { recursive: true });
    return writeFileSync(pending, `${out.status}\n`);
  }
  const statusFile = option("--status-file");
  if (statusFile !== null) writeFileSync(statusFile, `${out.status}\n`);
  else if (out.status.trim() !== published) writeStatus(out.pr, out.status);
  rmSync(pending, { force: true });
  if (out.merged) rmSync(keptFile(dirname(pending), keptName(out.pr)), { force: true });
}

// why: read whole before it is written, since a later report may name the copy itself.
function keepFindings({ copy }) {
  if (copy === null) return;
  const text = readFileSync(copy.from);
  mkdirSync(dirname(copy.to), { recursive: true });
  writeFileSync(copy.to, text);
}

function writeStatus(pr, text) {
  const dir = mkdtempSync(join(tmpdir(), "deliver-step-"));
  const path = join(dir, "status.md");
  writeFileSync(path, `${text}\n`);
  const done = node("issue-body.mjs", String(pr), "--pr", "set-section", "### Status", path);
  rmSync(dir, { recursive: true, force: true });
  if (done.status !== 0)
    fail(`could not write ### Status of #${pr}: ${said(done.stderr)}; run it again`);
}

// why: two callbacks for one issue can arrive in different worktrees of the same clone.
function lock(issue) {
  const path = pendingFile(issue) + ".lock";
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, String(process.pid), { flag: "wx" });
  process.once("exit", () => rmSync(path, { force: true }));
}

function startingCommit(stored, asked) {
  if (inputsFrom() === SOURCES.offline) return fromFile("--shas-file");
  const base = stored?.base ?? asked.flags.base ?? "main";
  return (
    "head " +
    execFileSync("git", ["rev-parse", "--verify", "origin/" + base + "^{commit}"], {
      encoding: "utf8",
    }).trim()
  );
}

function changing(raw, asked) {
  return raw !== null || asked.restart || asked.decisions.length > 0 || asked.fixes.length > 0;
}

function candidatePaths(inputs) {
  if (inputsFrom() === SOURCES.offline)
    return [...inputs.shas.matchAll(/^path (.+)$/gm)].map((match) => match[1]);
  const { mergeBase, head } = parseShas(inputs.shas);
  if (![mergeBase, head].every((sha) => /^[0-9a-f]{40}$/.test(sha)))
    throw new Error("fetch the candidate and merge base before checking scope");
  const diff = run("git", ["diff", "--name-only", "-z", "--no-renames", mergeBase, head, "--"]);
  if (diff.status !== 0) throw new Error(said(diff.stderr));
  return diff.stdout.split("\0").filter(Boolean);
}

function routingFor(inputs, asked, raw) {
  const stored = readState(inputs.status);
  const current = revision(stored);
  const expect = option("--expect");
  if (expect && expect !== current) throw new Error("stale revision, resume without a report");
  const caps = option("--caps");
  const profile = option("--route") ?? stored?.quality?.profile ?? (caps ? defaultProfile() : null);
  const requested = [
    "--result",
    "--retire",
    "--route",
    "--integrate",
    "--feature",
    "--plan",
    "--flow",
    "--scope",
  ].some((flag) => process.argv.includes(flag));
  if (!profile && !requested) return null;
  if (!profile) throw new Error("use --route on the first step of a new delivery");
  if (!process.argv.includes("--json")) throw new Error("use --json for T3 delivery");
  if (inputs.pr === null) inputs.shas = startingCommit(stored, asked);
  return {
    current,
    expect,
    profile,
    flow: option("--flow"),
    caps,
    scope: option("--scope"),
    paths: () => candidatePaths(inputs),
    feature: option("--feature"),
    plan: option("--plan"),
    integrate: process.argv.includes("--integrate"),
    result: option("--result"),
    retire: option("--retire"),
    reason: option("--reason"),
    restart: asked.restart,
    changed: changing(raw, asked),
  };
}

function incoming(inputs, asked, raw, source) {
  const routing = routingFor(inputs, asked, raw);
  const worker = workerReply(readState(inputs.status), routing, parseShas(inputs.shas));
  if (!worker) return { routing, raw, source };
  const reported = parseReport(readReport(worker.text).text);
  if (reported?.pr && reported.pr !== inputs.pr)
    throw new Error("worker report names a different PR than the issue branch");
  return {
    raw: worker.text,
    source: worker.id,
    routing: { ...routing, worker, result: null, expect: routing.current },
  };
}

function claimIssue(argv, inputs, raw) {
  if (!argv.includes("--claim")) return null;
  if (
    inputsFrom() === SOURCES.offline ||
    raw ||
    option("--result") ||
    issueOf(inputs.branch) !== Number(argv[0])
  )
    throw new Error("claim only a live issue before its first step");
  const claim = node("claim.mjs", argv[0]);
  if (claim.status !== 0) throw new Error(said(claim.stderr || claim.stdout));
  return claim.stderr.trim().split("\n").filter(Boolean);
}

function stepError(error, claimNotes) {
  const reason =
    error.stderr === undefined ? error.message.split("\n")[0] : said(String(error.stderr));
  if (claimNotes)
    return [...claimNotes, reason + "; claim succeeded, retry without --claim"].join("\n");
  return reason + (option("--result") ? "; delivery status unchanged" : "; nothing was written");
}

function main() {
  const argv = process.argv.slice(2);
  if (!/^\d+$/.test(argv[0] ?? "")) fail(USAGE, 2);
  const every = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1] ?? ""] : []));
  const file = option("--report");
  const raw = fromFile("--report");
  if (file !== null && raw === null) fail(`cannot read ${file}`);
  const asked = {
    decisions: every("--decision"),
    fixes: every("--fix"),
    restart: argv.includes("--restart"),
    flags: flags(),
  };
  const source = file === null ? null : realpathSync(file);
  let inputs;
  let out;
  let claimNotes = null;
  try {
    const result = option("--result");
    if (result) preflightResult(result);
    inputs = read(argv[0], raw);
    claimNotes = claimIssue(argv, inputs, raw);
    const store = dirname(pendingFile(argv[0]));
    out = answerTo({
      n: argv[0],
      ...incoming(inputs, asked, raw, source),
      store,
      ...inputs,
      ...asked,
    });
  } catch (error) {
    fail(stepError(error, claimNotes));
  }
  const notes = inputsFrom() === SOURCES.github ? rerunJobs(inputs.triage) : [];
  timed("write", () => write(out, inputs.published));
  const { stage = null, type } = out.action;
  recordStep({
    at: new Date().toISOString(),
    issue: out.issue,
    pr: out.pr,
    answer: type,
    stage,
    ms: Math.round(performance.now()),
    spent,
  });
  const lines = [...(claimNotes ?? []), ...notes, ...out.lines];
  const { issue, branch, pr, shas, action } = out;
  console.log(
    argv.includes("--json")
      ? JSON.stringify({
          issue,
          branch,
          pr,
          shas,
          action,
          lines,
          revision: revision(readState(out.status)),
        })
      : lines.join("\n"),
  );
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
