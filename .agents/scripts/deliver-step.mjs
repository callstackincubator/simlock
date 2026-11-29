#!/usr/bin/env node
// `node .agents/scripts/deliver-step.mjs <pr|issue> [--report <file>] [--decision <text>]...`:
// decides a delivery's next stage, so the orchestrator walks no path by hand. Run it once to
// start an issue and once after every stage report.
//
//   --report <file>    the report of the stage that just ended: the agent's output file (the
//                      `<output-file>` of its notification, a transcript), the gate's output
//                      file, or a text file holding either. Without it: the first build of an
//                      issue with no PR, else the step the PR's `### Status` names again.
//   --decision <text>  the choice taken on the `decide:` it printed for this report; the next
//                      prompt carries it as a `decision:` line. Repeat it per choice.
//   --base <branch>    first call only: the build starts from this branch, and the PR waits in
//                      its feature's stack instead of the gate. `--stacked` says only the latter.
//   --also <n,n>       first call only: more bugs bundled into the PR (coding rule 3).
//   --no-hardware      first call only: the slow lane is off for the run.
//
// It reads the PR with pr-shas.sh and its CI with ci-triage.mjs, re-runs the failed jobs of a
// run whose failures are all flaky or unknown, keeps what the next step needs in the PR body's
// `### Status` (two lines for a reader, the open Fix and Ledger lines, one `State:` line), and
// prints one answer:
//
//   spawn: <agent type>      then `description:` and, under `prompt:`, the whole prompt: start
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
// again while its report lists `remaining` and built a cycle; audit; review round 1; a fix run
// and the check its `Rerun:` names while a report has Fix lines, up to round 1, round 2, one
// fix-check and one more fix-check when no `Spec needs` is open; the slow lane when the audit
// named `hardware` lines, with a hardware-fix run per failed lane run, six at most, and one
// fix-check over the loop; then the gate. CI failures ci-triage calls `reach`, an `unknown` one
// red twice, and `mergeable false` join the next fix run, or get one of their own. A round 1 or
// 2 that reports `Assessment: incomplete` having started no lens runs once more. It parks on any
// other incomplete report, a build that made no progress, findings open past the cap, a lane
// that cannot run or gave up, CI red at the gate twice, and anything else the gate refuses.
//
// Offline, for tests and replays: `--status-file <f>` holds the Status text in place of the PR
// body, `--shas-file <f>` and `--triage-file <f>` the two scripts' output, `--branch <kind/n>`
// the branch; then nothing is read from or written to GitHub. Exits 0 with an answer, 1 when it
// cannot read its inputs, 2 on a usage error. The repo is GH_REPO, else the origin remote's.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { option, repository } from "./cli-args.mjs";
import { parsed } from "./transcripts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE =
  "usage: deliver-step.mjs <pr|issue> [--report <file>] [--decision <text>]... [--base <branch>] [--stacked] [--also <n,n>] [--no-hardware]";
const LENSES = new Set(["spec-reviewer", "code-reviewer", "claims-reviewer"]);
const LANE_RUNS = 6;
const FIX_RUNS = 2;
const REVIEW_KEYS = [
  "Assessment",
  "Risk",
  "Spec review",
  "Fix",
  "Ledger",
  "Out of scope",
  "Notes",
  "Rejected",
  "Spec needs",
  "Rerun",
  "Why",
  "Findings file",
];
const IMPLEMENTER_KEYS = [
  "Assessment",
  "tests",
  "remaining",
  "audit",
  "fixes",
  "run",
  "hardware",
  "flaky",
  "assumptions",
  "open",
];
const HARDWARE_KEYS = ["Ran", "Lines", "Evidence"];

// why: an agent's output file is its transcript; the report is its last text, and a reviewer's
// lens runs are its Agent calls. Any other file is the report's text, lens runs unknown.
export function readReport(raw) {
  const records = raw.split("\n").map(parsed);
  if (records.find(Boolean)?.type === undefined) return { text: clean(raw), lenses: null };
  const blocks = records
    .filter((r) => r?.type === "assistant")
    .flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : []));
  const texts = blocks.filter((b) => b.type === "text" && b.text?.trim());
  return {
    text: clean(texts.at(-1)?.text ?? ""),
    lenses: blocks.filter((b) => b.type === "tool_use" && LENSES.has(b.input?.subagent_type))
      .length,
  };
}

// why: a notification's text arrives HTML-escaped, and a block is often inside a code fence.
function clean(text) {
  const entities = { "&gt;": ">", "&lt;": "<", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
  return text
    .replace(/\r/g, "")
    .replace(/&(?:gt|lt|quot|#39|amp);/g, (e) => entities[e])
    .split("\n")
    .filter((l) => !/^\s*```/.test(l))
    .join("\n");
}

// why: a key's value is the rest of its line and the lines under it, to the next key; an
// implementer's block ends at its first line that is neither a key nor indented.
function sections(text, keys, from, indentedOnly) {
  const out = Object.fromEntries(keys.map((k) => [k, []]));
  const keyOf = (line) => keys.find((k) => line.startsWith(`${k}:`));
  let current = null;
  for (const line of text.split("\n").slice(from)) {
    const key = keyOf(line);
    if (key !== undefined) {
      current = key;
      pushItem(out[key], line.slice(key.length + 1));
    } else if (indentedOnly && !/^\s{2,}\S/.test(line)) {
      current = null;
    } else if (current !== null) {
      pushItem(out[current], line);
    }
  }
  return out;
}

function pushItem(list, raw) {
  const item = raw.trim().replace(/^- /, "");
  if (item !== "" && item !== "none") list.push(item);
}

const headerAt = (text, shape) => text.split("\n").findIndex((l) => shape.test(l));
const complete = (assessment) => /^complete\b/.test(assessment[0] ?? "");

const REPORTS = [
  {
    kind: "implementer",
    shape: /^issue: #?\d+\b.*\bmode: /,
    read(text, at) {
      const head = text.split("\n")[at];
      const word = (key) => new RegExp(`\\b${key}: #?(\\S+)`).exec(head)?.[1] ?? null;
      const s = sections(text, IMPLEMENTER_KEYS, at + 1, true);
      const cycles = /\bcycles: (\d+)\/(\d+)/.exec(text);
      return {
        mode: word("mode"),
        issue: Number(word("issue")),
        branch: word("branch"),
        pr: /^\d+$/.test(word("pr") ?? "") ? Number(word("pr")) : null,
        complete: complete(s.Assessment),
        assessment: s.Assessment[0] ?? "",
        built: cycles === null ? null : Number(cycles[1]),
        remaining: s.remaining,
        hardware: s.hardware.join(", "),
        fixes: s.fixes,
        open: s.open,
      };
    },
  },
  {
    kind: "review",
    shape: /^PR: #\d+\s+Round:/,
    read(text, at) {
      const head = text.split("\n")[at];
      const s = sections(text, REVIEW_KEYS, at + 1, false);
      return {
        round: /\bRound:\s*(?:round\s*)?(1|2|fix-check)/.exec(head)?.[1] ?? null,
        commit: /\bCommit:\s*([0-9a-f]{7,40})/.exec(head)?.[1] ?? null,
        complete: complete(s.Assessment),
        assessment: s.Assessment[0] ?? "",
        fixes: s.Fix.map((l) => l.replace(/^Fix:\s*/, "")),
        ledger: s.Ledger,
        specNeeds: s["Spec needs"],
        rerun: /^(round 2|fix-check)/.exec(s.Rerun[0] ?? "")?.[1] ?? "none",
        findings: s["Findings file"][0] ?? null,
      };
    },
  },
  {
    kind: "hardware",
    shape: /^PR: #\d+\s+Hardware:/,
    read(text, at) {
      const head = text.split("\n")[at];
      const s = sections(text, HARDWARE_KEYS, at + 1, false);
      return {
        result: /Hardware:\s*(pass|fail|busy|unavailable)/.exec(head)?.[1] ?? "unavailable",
        detail: /Hardware:\s*\w+\s*(.*)$/.exec(head)?.[1] ?? "",
        ran: s.Ran[0] ?? "",
        lines: s.Lines.join(", "),
        evidence: s.Evidence,
      };
    },
  },
  {
    kind: "gate",
    shape: /^(?:merged #\d+|not merged: )/,
    read(text) {
      const lines = text.split("\n");
      const merged = lines.find((l) => /^merged #\d+/.test(l));
      return { merged: merged ?? null, refusal: lines.find((l) => l.startsWith("not merged: ")) };
    },
  },
];

export function parseReport(text) {
  for (const { kind, shape, read } of REPORTS) {
    const at = headerAt(text, shape);
    if (at !== -1) return { kind, ...read(text, at) };
  }
  return null;
}

export function parseShas(text) {
  const value = (key) => new RegExp(`^${key} (\\S+)`, "m").exec(text)?.[1] ?? "unknown";
  return {
    base: value("base"),
    mergeBase: value("merge-base"),
    head: value("head"),
    baseRef: value("base-ref"),
    mergeable: value("mergeable"),
    top: /^stack .*#(\d+)\s*$/m.exec(text)?.[1] ?? null,
  };
}

// why: after a `stale:` line the lines describe an older commit, and nobody acts on them.
export function parseTriage(text) {
  const out = { stale: null, reach: [], unknown: [], inherited: [], reruns: [] };
  let into = null;
  for (const line of text.split("\n")) {
    const stale = /^stale: .* are (pending|missing)$/.exec(line);
    if (stale)
      return { ...out, stale: stale[1], reach: [], unknown: [], inherited: [], reruns: [] };
    const classed = /^(reach|unknown|base|flaky) (.+)$/.exec(line);
    const rerun = /^rerun (\d+)$/.exec(line);
    if (rerun) out.reruns.push(rerun[1]);
    if (classed) {
      into = { reach: out.reach, unknown: out.unknown, base: out.inherited }[classed[1]] ?? null;
      into?.push(classed[2]);
    } else if (/^\s{2}\S/.test(line) && into !== null) {
      into.push(`  ${line.trim()}`);
    }
  }
  return out;
}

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
  done: null,
  mode: null,
  built: 0,
  progress: true,
  complete: true,
  assessment: "",
  remaining: [],
  open: [],
  hardware: "",
  rounds: [],
  round: null,
  commit: null,
  checkedBase: null,
  rerun: "none",
  lenses: null,
  incomplete: {},
  specNeeds: [],
  findings: null,
  next: null,
  fixRuns: 0,
  lane: { runs: 0, fails: 0, fixes: 0, ok: false, passed: null, known: [] },
  hw: null,
  gate: { red: 0, refusal: null, merged: null },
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
    ...block("Fix", fixes),
    ...block("Ledger", ledger),
    `State: ${JSON.stringify(Object.fromEntries(kept))}`,
  ].join("\n");
}

const short = (sha) => (sha ?? "").slice(0, 7);
const implementWord = (s) => (s.pr === null ? "build running" : `${s.mode ?? "build"} done`);

function reviewWord(s) {
  if (s.round === null) return "not run";
  if (!s.complete && s.done === "review") return `${roundName(s.round)} incomplete`;
  const open = s.fixes.length === 0 ? "passed" : `${s.fixes.length} fixes open`;
  return `${roundName(s.round)} at ${short(s.commit)}, ${open}`;
}

function hardwareWord(s) {
  if (s.hardware === "") return "n/a";
  if (s.lane.ok) return "pass";
  return s.lane.runs === 0 ? `lines ${s.hardware} not run` : `${s.hw?.result}, ${s.lane.runs} runs`;
}

function gateWord(s, answer) {
  if (s.gate.merged !== null) return "merged";
  if (s.stacked && answer.type === "finish") return "waiting for the stack";
  return s.gate.red === 0 ? "not run" : `red ${s.gate.red}x`;
}

const roundName = (r) => (r === "fix-check" ? "fix-check" : `round ${r}`);

const ABSORB = {
  implementer(state, r) {
    const mode = r.mode;
    const base = { ...state, done: mode, mode, issue: r.issue, branch: r.branch ?? state.branch };
    const next = {
      ...base,
      pr: r.pr ?? state.pr,
      complete: r.complete,
      assessment: r.assessment.slice(0, 200),
      open: specNeeds(r.open),
      remaining: r.remaining,
    };
    if (mode === "build" || mode === "refactor") {
      next.progress = r.built === null || r.built > state.built;
      next.built = r.built ?? state.built;
    }
    if (mode === "audit" && r.hardware !== "") next.hardware = r.hardware;
    if (mode === "fix") Object.assign(next, { fixes: [], fixRuns: state.fixRuns + 1 });
    if (mode === "hardware-fix") next.lane = laneAfterFix(state.lane, r.open);
    return next;
  },
  review(state, r, lenses, shas) {
    const next = {
      ...state,
      done: "review",
      round: r.round,
      complete: r.complete,
      assessment: r.assessment.slice(0, 200),
      lenses,
      fixRuns: 0,
    };
    if (!r.complete) {
      next.incomplete = { ...state.incomplete, [r.round]: (state.incomplete[r.round] ?? 0) + 1 };
      return next;
    }
    const trigger = r.round === "fix-check" ? `:${state.next?.trigger ?? "review"}` : "";
    return {
      ...next,
      rounds: [...state.rounds, `${r.round}${trigger}:${r.commit}`],
      commit: r.commit,
      checkedBase: shas.base,
      rerun: r.rerun,
      fixes: r.fixes,
      ledger: r.ledger,
      specNeeds: r.specNeeds,
      findings: r.findings ?? state.findings,
      decisions: [],
      next: null,
      // why: fixes a check found after the lane passed may change what a device does.
      lane: { ...state.lane, ok: state.lane.ok && r.fixes.length === 0 },
    };
  },
  hardware(state, r) {
    const lane = { ...state.lane };
    if (r.result === "pass" || r.result === "fail") lane.runs += 1;
    if (r.result === "fail") lane.fails += 1;
    if (r.result === "pass") lane.ok = true;
    lane.passed ??= state.commit;
    return { ...state, done: "hardware", hw: r, lane };
  },
  gate(state, r) {
    const red = /CI not green/.test(r.refusal ?? "") ? 1 : 0;
    return {
      ...state,
      done: "gate",
      gate: { red: state.gate.red + red, refusal: r.refusal ?? null, merged: r.merged },
    };
  },
};

function laneAfterFix(lane, open) {
  const known = open.filter((l) => l.startsWith("base fails:")).map((l) => l.slice(11).trim());
  return { ...lane, fixes: lane.fixes + 1, known: [...new Set([...lane.known, ...known])] };
}

const specNeeds = (lines) => lines.filter((l) => /^spec needs:/i.test(l));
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

function implementer(state, env, mode, extra, summary) {
  // why: the guard's ledger tag has no `refactor` stage; a refactor is the issue's build.
  const stage = mode === "refactor" ? "build" : mode;
  const round = mode === "fix" ? state.round : null;
  return {
    type: "spawn",
    agent: "implementer",
    description: `#${state.issue} ${mode === "build" || mode === "refactor" ? "implement" : mode === "fix" ? "implement fix" : mode}`,
    prompt: [
      ledgerTag(state, stage, round),
      ...identity(state),
      `mode: ${mode}`,
      ...(state.pr === null ? optional("base", state.base) : shaLines(env.shas)),
      ...extra,
    ],
    summary,
  };
}

function fixRun(state, env, fixes, next) {
  const after = next.round === "1" ? "review round 1" : roundName(next.round);
  const answer = implementer(
    state,
    env,
    "fix",
    [
      ...optional("previous", state.commit),
      ...optional("findings", state.findings),
      ...state.decisions.map((d) => `decision: ${d}`),
      ...list("fixes", fixes),
      ...list("resolution-ledger", state.ledger),
    ],
    `implement fix, then ${after}`,
  );
  return { ...answer, state: { next } };
}

function reviewer(state, env, round, trigger) {
  const later = round !== "1";
  const moved = later && state.checkedBase !== null && state.checkedBase !== env.shas.base;
  return {
    type: "spawn",
    agent: "reviewer",
    description: `#${state.issue} review ${round === "fix-check" ? round : `r${round}`}`,
    prompt: [
      ledgerTag(state, "review", round),
      ...identity(state),
      `round: ${round}`,
      ...shaLines(env.shas),
      ...(later ? optional("previous", state.commit) : []),
      ...(moved ? [`previous-base: ${state.checkedBase}`] : []),
      ...(later ? optional("findings", state.findings) : []),
      ...(later ? list("resolution-ledger", state.ledger) : []),
    ],
    summary: `review ${roundName(round)}`,
    state: { next: later ? { round, trigger } : null },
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
      `lines: ${state.hardware}`,
      `attempt: ${state.lane.runs + 1}`,
      ...list("known", state.lane.known),
    ],
    summary: `hardware, lane run ${state.lane.runs + 1}`,
  };
}

function finish(state, hold) {
  const rounds = state.rounds.map((r) => `--round ${r}`).join(" ");
  const skipped = state.branch?.startsWith("refactor/") ? " --skipped spec" : "";
  const commands = [
    "tick every Done when line in the PR body",
    `node .agents/scripts/review-ledger.mjs ${state.pr} --issue ${state.issue} --findings ${state.findings ?? "<file>"} ${rounds}${skipped}`,
    `gh pr ready ${state.pr}`,
  ];
  if (hold !== undefined) commands.push(`gh pr edit ${state.pr} --add-label needs-hardware`);
  else if (state.stacked) commands.push("the PR waits in its feature's stack: no gate");
  else commands.push(`.agents/scripts/merge-pr.sh ${state.pr}`);
  const then = hold === undefined ? (state.stacked ? "the stack" : "the gate") : "park";
  return { type: "finish", commands, park: hold, summary: `finish the PR body, then ${then}` };
}

// why: what CI and GitHub ask of the next fix run, beside the review's findings.
function ciFixes(state, env) {
  const twice = env.triage.unknown.filter((l) => !l.startsWith("  ") && state.unknown.includes(l));
  const reach = [...env.triage.reach, ...twice].map((l) =>
    l.startsWith("  ") ? `ci: ${l}` : `ci: ${l}`,
  );
  const merge = env.shas.mergeable === "false" ? [`stack: merge origin/${env.shas.baseRef}`] : [];
  return { lines: [...reach, ...merge], trigger: reach.length > 0 ? "ci" : "merge" };
}

function afterReviewPass(state, env) {
  const ci = ciFixes(state, env);
  if (ci.lines.length > 0)
    return fixRun(state, env, ci.lines, { round: "fix-check", trigger: ci.trigger });
  if (state.hardware === "" || state.lane.ok) return finish(state);
  if (state.noHardware) return finish(state, "needs-hardware: the run has the slow lane off");
  return verifier(state);
}

// why: round 1, round 2 and one fix-check on review findings; a second such fix-check is the
// one extension, and only with no Spec needs open (REVIEW.md).
function checkAfterFixes(state) {
  if (state.round === "1") return state.rerun === "round 2" ? "2" : "fix-check";
  if (state.round === "2") return "fix-check";
  const done = state.rounds.filter((r) => r.startsWith("fix-check:review:")).length;
  const asked = state.next === null && state.rounds.at(-1)?.startsWith("fix-check:review:") ? 0 : 1;
  if (done + asked <= 1) return "fix-check";
  return done + asked === 2 && state.specNeeds.length === 0 ? "fix-check" : null;
}

function afterIncompleteReview(state, env) {
  const first = (state.incomplete[state.round] ?? 0) === 1;
  if (first && state.round !== "fix-check" && state.lenses === 0) {
    const answer = reviewer(state, env, state.round, state.next?.trigger ?? "review");
    return {
      ...answer,
      state: {},
      summary: `${answer.summary} again: the first run started no lens`,
    };
  }
  return park(`review ${roundName(state.round)} is incomplete: ${state.assessment}`);
}

const PLAN = {
  start(state, env) {
    const mode = state.branch.startsWith("refactor/") ? "refactor" : "build";
    return implementer(state, env, mode, [], "implement");
  },
  build(state, env) {
    const needs = specNeeds(state.open);
    if (needs.length > 0 && state.decisions.length === 0) return decide(needs.join("; "));
    if (state.remaining.length > 0 || !state.complete) {
      if (!state.progress || state.remaining.length === 0)
        return park(`the build stopped short: ${state.assessment || "no cycle built"}`);
      const decisions = state.decisions.map((d) => `decision: ${d}`);
      const extra = [...decisions, ...list("remaining", state.remaining)];
      return implementer(state, env, "build", extra, "implement, the remaining Tests lines");
    }
    if (state.pr === null) return park("the build reported no PR");
    return implementer(state, env, "audit", [], "audit, then review round 1");
  },
  refactor(state, env) {
    if (state.pr === null || !state.complete)
      return park(`the refactor stopped short: ${state.assessment || "no PR"}`);
    return PLAN.audit(state, env);
  },
  audit(state, env) {
    const needs = specNeeds(state.open);
    if (needs.length > 0 && state.decisions.length === 0) return decide(needs.join("; "));
    if (!state.complete) return park(`the ${state.mode} is incomplete: ${state.assessment}`);
    const ci = ciFixes(state, env);
    const fixes = [...needs.map((n) => n.replace(/^spec needs:\s*/i, "spec: ")), ...ci.lines];
    if (fixes.length > 0) return fixRun(state, env, fixes, { round: "1", trigger: "review" });
    return reviewer(state, env, "1", "review");
  },
  fix(state, env) {
    const needs = specNeeds(state.open);
    if (needs.length > 0 && state.decisions.length === 0) return decide(needs.join("; "));
    if (!state.complete) return park(`the fix run is incomplete: ${state.assessment}`);
    const next = state.next ?? { round: "1", trigger: "review" };
    const ci = ciFixes(state, env);
    if (ci.lines.length === 0) return reviewer(state, env, next.round, next.trigger);
    if (state.fixRuns < FIX_RUNS) return fixRun(state, env, ci.lines, next);
    return park(`CI is red after ${state.fixRuns} fix runs in a row: ${ci.lines.join("; ")}`);
  },
  "hardware-fix"(state) {
    const needs = specNeeds(state.open);
    if (needs.length > 0 && state.decisions.length === 0) return decide(needs.join("; "));
    return verifier(state);
  },
  review(state, env) {
    if (!state.complete) return afterIncompleteReview(state, env);
    if (state.specNeeds.length > 0 && state.decisions.length === 0)
      return decide(state.specNeeds.join("; "));
    if (state.fixes.length === 0) return afterReviewPass(state, env);
    const round = checkAfterFixes(state);
    if (round === null)
      return park(`${state.fixes.length} blocking findings open after the last check`);
    const fixes = [...state.fixes, ...ciFixes(state, env).lines];
    return fixRun(state, env, fixes, { round, trigger: "review" });
  },
  hardware(state, env) {
    const hw = state.hw;
    if (hw.result === "busy" || hw.result === "unavailable")
      return finish(state, `needs-hardware: the lane is ${hw.result} ${hw.detail}`.trim());
    if (hw.result === "fail") return afterLaneFail(state, env);
    if (/not covered/.test(hw.lines) && state.lane.known.length > 0)
      return park(`a Done when line is unproven, its test fails without the PR: ${hw.lines}`);
    if (state.lane.fixes > 0 && state.next === null) {
      const from = { ...state, commit: state.lane.passed };
      return reviewer(from, env, "fix-check", "hardware");
    }
    return finish(state);
  },
  gate(state, env) {
    if (state.gate.merged !== null)
      return { type: "done", text: state.gate.merged, summary: "nothing" };
    const refusal = state.gate.refusal ?? "the gate printed no result";
    if (/CI not green/.test(refusal)) return afterRedGate(state, env, refusal);
    if (/not mergeable/.test(refusal)) {
      const fixes = [`stack: merge origin/${env.shas.baseRef}`];
      return fixRun(state, env, fixes, { round: "fix-check", trigger: "merge" });
    }
    return park(refusal);
  },
};

function afterLaneFail(state, env) {
  if (state.lane.fails >= LANE_RUNS) return park(`the slow lane failed ${state.lane.fails} times`);
  const from = { ...state, commit: state.lane.passed };
  const fixes = [...state.hw.evidence, `load: ${state.hw.ran}`];
  const extra = [...optional("previous", from.commit), ...list("fixes", fixes)];
  return implementer(from, env, "hardware-fix", extra, "hardware-fix, then the lane again");
}

function afterRedGate(state, env, refusal) {
  if (state.gate.red > 1) return park(refusal);
  const ci = ciFixes(state, env);
  if (ci.lines.length > 0)
    return fixRun(state, env, ci.lines, { round: "fix-check", trigger: ci.trigger });
  if (env.triage.reruns.length > 0 || env.triage.stale !== null)
    return {
      type: "gate",
      command: `.agents/scripts/merge-pr.sh ${state.pr}`,
      summary: "the gate again",
    };
  return fixRun(state, env, [`ci: ${refusal}`], { round: "fix-check", trigger: "ci" });
}

// why: one step: fold the report in, unless this report was folded in already, then plan.
export function step(before, input) {
  const { report, lenses = null, decisions = [], env } = input;
  let state = { ...before, decisions: [...before.decisions, ...decisions] };
  const digest =
    report === null
      ? null
      : createHash("sha1").update(JSON.stringify(report)).digest("hex").slice(0, 12);
  const fresh = report !== null && digest !== before.last;
  if (fresh) {
    state = ABSORB[report.kind](state, report, lenses, env.shas);
    state = { ...state, last: digest, decisions };
  }
  const answer = PLAN[state.done ?? "start"](state, env);
  const reran =
    fresh && env.triage.stale === null ? env.triage.unknown.filter((l) => !l.startsWith("  ")) : [];
  const { state: patch = {}, ...rest } = answer;
  return {
    state: { ...state, ...patch, unknown: [...new Set([...state.unknown, ...reran])] },
    answer: rest,
  };
}

export function render(answer) {
  if (answer.type === "spawn")
    return [
      `spawn: ${answer.agent}`,
      `description: ${answer.description}`,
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

function github(n) {
  const nwo = repository();
  const api = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", "-X", "GET", `repos/${nwo}/${path}`], { encoding: "utf8" }),
    );
  const issue = api(`issues/${n}`);
  if (issue.pull_request !== undefined)
    return { pr: Number(n), branch: api(`pulls/${n}`).head.ref };
  const kind = issue.labels.map((l) => /^(bug|task|refactor):/.exec(l.name)?.[1]).find(Boolean);
  if (kind === undefined) fail(`#${n} has no bug:, task: or refactor: label, so no branch`);
  const branch = `${kind}/${n}`;
  const open = api(`pulls?head=${nwo.split("/")[0]}:${branch}&state=open`);
  return { pr: open[0]?.number ?? null, branch };
}

function target(n, offline) {
  const given = option("--branch");
  if (offline) return { pr: null, branch: given };
  return github(n);
}

// why: sh scripts start through Git Bash on Windows, which has no shebang.
function shas(pr) {
  const file = option("--shas-file");
  if (file !== null) return parseShas(readFileSync(file, "utf8"));
  if (pr === null) return parseShas("");
  const script = join(HERE, "pr-shas.sh");
  const out =
    process.platform === "win32" ? run("bash", [script, String(pr)]) : run(script, [String(pr)]);
  return parseShas(out.stdout);
}

function triage(pr, notes) {
  const file = option("--triage-file");
  if (file !== null) return parseTriage(readFileSync(file, "utf8"));
  if (pr === null) return parseTriage("");
  const out = parseTriage(node("ci-triage.mjs", String(pr)).stdout);
  for (const id of out.reruns) {
    const rerun = run("gh", ["run", "rerun", id, "--failed"]);
    notes.push(
      `note: ${rerun.status === 0 ? "re-ran" : "could not re-run"} the failed jobs of run ${id}`,
    );
  }
  return out;
}

function statusOf(pr, file) {
  if (file !== null) return existsSync(file) ? readFileSync(file, "utf8") : "";
  if (pr === null) return "";
  return node("issue-body.mjs", String(pr), "--pr", "get-section", "### Status").stdout;
}

function writeStatus(pr, file, text) {
  if (file !== null) return writeFileSync(file, `${text}\n`);
  const dir = mkdtempSync(join(tmpdir(), "deliver-step-"));
  const path = join(dir, "status.md");
  writeFileSync(path, `${text}\n`);
  const out = node("issue-body.mjs", String(pr), "--pr", "set-section", "### Status", path);
  rmSync(dir, { recursive: true, force: true });
  if (out.status !== 0)
    fail(`could not write ### Status of #${pr}: ${out.stderr.trim()}; run it again`);
}

function firstState(n, where) {
  if (where.branch === null) fail("a first step offline needs --branch <kind/n>", 2);
  const base = option("--base");
  return {
    ...structuredClone(EMPTY),
    issue: Number(/\/(\d+)$/.exec(where.branch)?.[1] ?? n),
    branch: where.branch,
    pr: where.pr,
    base,
    stacked: base !== null || process.argv.includes("--stacked"),
    also: option("--also"),
    noHardware: process.argv.includes("--no-hardware"),
  };
}

function main() {
  const argv = process.argv.slice(2);
  const n = argv[0];
  if (!/^\d+$/.test(n ?? "")) fail(USAGE, 2);
  const statusFile = option("--status-file");
  const reportFile = option("--report");
  const decisions = argv.flatMap((a, i) => (a === "--decision" ? [argv[i + 1] ?? ""] : []));
  const input =
    reportFile === null ? { text: "", lenses: null } : readReport(readFileSync(reportFile, "utf8"));
  const report = reportFile === null ? null : parseReport(input.text);
  if (reportFile !== null && report === null)
    fail(
      `${reportFile} holds no report block: ask the agent for it with SendMessage, then run this again`,
    );

  const where = target(n, statusFile !== null);
  const pr = report?.pr ?? where.pr;
  const stored = readState(statusOf(pr, statusFile));
  if (stored === null && report === null && pr !== null)
    fail(`#${pr} has no State line in its ### Status: pass the last stage's report with --report`);
  const before = stored ?? firstState(n, { ...where, branch: report?.branch ?? where.branch, pr });

  const notes = [];
  const env = { shas: shas(pr), triage: triage(pr, notes) };
  if (env.triage.inherited.length > 0)
    notes.push(
      `note: CI fails as on the base branch: run .agents/scripts/stack-sync.sh ${env.shas.top ?? pr}, then let CI run`,
    );
  const { state, answer } = step(before, { report, lenses: input.lenses, decisions, env });
  if (state.pr !== null) writeStatus(state.pr, statusFile, statusText(state, answer));
  console.log([...notes, ...render(answer)].join("\n"));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
