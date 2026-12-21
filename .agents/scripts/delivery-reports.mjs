// Stage reports accepted by deliver-step.mjs after transport checks. Older transcripts
// list lens starts rather than the completed assignments in the Workers line.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parsed } from "./transcripts.mjs";

const LENSES = new Set(["spec-reviewer", "code-reviewer", "claims-reviewer"]);
const REVIEW_KEYS = [
  "Assessment",
  "Risk",
  "Workers",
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
  "observed",
  "remaining",
  "audit",
  "fixes",
  "run",
  "hardware",
  "flaky",
  "assumptions",
  "open",
];
// why: in a list a line that starts with "none" is an empty list; in a sentence it is a word.
const PROSE = new Set(["Assessment"]);
const HARDWARE_KEYS = ["Ran", "Lines", "Evidence"];
// why: some reviewers list under Fix a finding they then call fixed and verified.
const FIXED = /\bfixed in [0-9a-f]{7,40}\b/i;

// why: an agent's output file is its transcript; the report is its last text, and a reviewer's
// lens runs are its Agent calls. Any other file is the report's text, lens runs unknown.
export function reviewWorkers(text) {
  const line = /^Workers: (.*)$/m.exec(text)?.[1];
  if (line === undefined) return null;
  return [...line.matchAll(/(?:^|\s)(spec|code|claims)=([^\s,]+)/g)].map(([, lens, id]) => ({
    lens,
    id,
  }));
}

export function readReport(raw) {
  const records = raw.split("\n").map(parsed);
  if (records.find(Boolean)?.type === undefined)
    return { text: clean(raw), lenses: reviewWorkers(raw)?.length ?? null };
  const blocks = records
    .filter((r) => r?.type === "assistant")
    .flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : []));
  const texts = blocks.filter((b) => b.type === "text" && b.text?.trim());
  return {
    text: clean(texts.at(-1)?.text ?? ""),
    lenses:
      reviewWorkers(texts.at(-1)?.text ?? "")?.length ??
      blocks.filter((b) => b.type === "tool_use" && LENSES.has(b.input?.subagent_type)).length,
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
      pushItem(out[key], line.slice(key.length + 1), PROSE.has(key));
    } else if (indentedOnly && !/^\s{2,}\S/.test(line)) {
      current = null;
    } else if (current !== null) {
      pushItem(out[current], line, PROSE.has(current));
    }
  }
  return out;
}

function pushItem(list, raw, prose) {
  const item = raw.trim().replace(/^- /, "");
  if (item !== "" && (prose || !/^none\b/i.test(item))) list.push(item);
}

const headerAt = (text, shape) => text.split("\n").findIndex((l) => shape.test(l));
const complete = (assessment) => /^complete\b/.test(assessment[0] ?? "");
// why: an implementer report says it is incomplete in so many words; one with no Assessment
// line claims nothing missing.
const claimsComplete = (assessment) => !/^incomplete\b/.test(assessment[0] ?? "");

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
        complete: claimsComplete(s.Assessment),
        assessment: s.Assessment[0] ?? "",
        built: cycles === null ? null : Number(cycles[1]),
        ...(s.observed.length && { observed: s.observed.join(" ").slice(0, 300) }),
        remaining: s.remaining,
        hardware: /^(?:none|n\/a)\b/i.test(s.hardware[0] ?? "none") ? "" : s.hardware.join(", "),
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
        pr: Number(/^PR: #(\d+)/.exec(head)[1]),
        round: /\bRound:\s*(?:round\s*)?(1|2|fix-check)/.exec(head)?.[1] ?? null,
        commit: /\bCommit:\s*([0-9a-f]{7,40})/.exec(head)?.[1] ?? null,
        complete: complete(s.Assessment),
        assessment: s.Assessment.join(" "),
        fixes: s.Fix.map((l) => l.replace(/^Fix:\s*/, "")).filter((l) => !FIXED.test(l)),
        ledger: s.Ledger,
        specNeeds: s["Spec needs"],
        rerun: /^(round 2|fix-check)/.exec(s.Rerun[0] ?? "")?.[1] ?? "none",
        highRisk: /^(?:Risk:\s*)?high\b/i.test(s.Risk[0] ?? ""),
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
        pr: Number(/^PR: #(\d+)/.exec(head)[1]),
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
    if (stale) return { ...out, stale: stale[1] };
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

export function reportOf(raw) {
  if (raw === null) return { report: null, lenses: null };
  const { text, lenses } = readReport(raw);
  const report = parseReport(text);
  if (report === null)
    throw new Error("the report holds no report block: ask the agent for it with SendMessage");
  return { report, lenses };
}

// why: an ADR PR's branch names its feature; a delivery branch names its issue.
export function issueOf(branch) {
  return Number(
    /^(?:bug|task|refactor)\/(\d+)$|^feature\/(\d+)-adr/
      .exec(branch ?? "")
      ?.slice(1)
      .find(Boolean) ?? NaN,
  );
}

export function runGuard(input, report) {
  const agent_type = {
    implementer: "implementer",
    review: "reviewer",
    hardware: "hardware-verifier",
  }[report.kind];
  const check = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("report-guard.mjs", import.meta.url))],
    {
      encoding: "utf8",
      input: JSON.stringify({
        agent_type,
        assignment: input.worker,
        agent_transcript_path: input.source,
        last_assistant_message: input.text,
      }),
    },
  );
  if (check.status !== 0 || check.stdout.trim())
    throw new Error(check.stdout.trim() || "report guard unavailable");
}
