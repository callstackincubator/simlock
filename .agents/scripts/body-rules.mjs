// `bodyDefects(text)`: what delivery rules 2, 8 and 12 say about a body or comment an agent
// posts, for the gh shim (gh-shim.mjs) to refuse as it is posted. One sentence per defect, naming the
// rule; an empty list when the body passes. Words are counted outside code blocks, without
// headings and the footer line.
//
//   every body          the last line is `*Written by an agent.*` (rule 12)
//   `## Answer`         the last line is RELAYED in its place (rule 21): `ask.mjs answer` writes
//                       the maintainer's choice, and `writtenByAgent` reads it as a person's
//   `## Handoff`        Done, Not done, Findings, Blocked on, once each and in that order (rule
//                       2); at most 150 words
//   `## Reproduction`   (a triage report, maybe after `Supersedes the report above.`) the
//                       headings Reproduction, Cases, Root cause, Same cause elsewhere, Simplest
//                       fix, Alternatives rejected, Risk, Fast track and an optional Side
//                       findings, in order (rule 8); in Reproduction a line `Seen on: device`,
//                       `Seen on: tool output` or `Seen on: fakes` (pr-body-check.mjs reads it
//                       for testing rule 9) and a line `Commit <sha>.`, the commit the report
//                       was read at (review-inputs.sh lists what `main` changed since); under
//                       Cases one bullet per case the reporter stated, each `pinned: <test
//                       row>`, `not a defect: <why>` or `split: #<n>`; a `path:line` in Root
//                       cause; under Same cause elsewhere a `Searched:` line and each bullet
//                       `in this fix`, `filed: #<n>` or `unaffected: <why>`; at most three
//                       Alternatives lines and three Risk bullets; under Fast track the five
//                       FAST_TRACK lines, each `yes` or `no — <why>` (rule 17); at most 300
//                       words outside Cases, Same cause elsewhere and Fast track
//   `## Escaped`        (what the weekly escaped-bugs.mjs run records on a fixed bug) the lines
//                       `Origin:`, `Class:` with one of ESCAPED_CLASSES and `Missed by:` with
//                       one of ESCAPED_STAGES
//   `Spec updated:`     one line and the footer
//   `## Review notes`   every note one bullet on one line
//
// For fast-track.mjs: `FAST_TRACK`, the facts a triage report answers under `## Fast track`, in
// order; `fastTrackFacts(text)`, null when `text` is not a triage report, else its Fast track
// lines as `{ name, yes, why }` (none when the section is missing or a line is out of shape);
// `SMALL_CHANGE`, the facts a spec brief answers under `## Small change` (rule 19), and
// `smallChangeFacts(text)`, null when `text` has no such section, else its lines in the same
// shape; `writtenByAgent(text)`, whether the body ends with the footer; `handoffPart(text, name)`, the
// text of one of a handoff's four parts on one line, read as the check above reads its labels
// (null when the part is missing).
const FOOTER = /^[*_]Written by an agent\.[*_]$/;
export const RELAYED = "_The maintainer's answer, relayed by an agent._";
const HANDOFF = ["Done", "Not done", "Findings", "Blocked on"];
const TRIAGE = [
  "Reproduction",
  "Cases",
  "Root cause",
  "Same cause elsewhere",
  "Simplest fix",
  "Alternatives rejected",
  "Risk",
  "Fast track",
];
export const FAST_TRACK = [
  "Fix tried",
  "One component",
  "Nothing public broken",
  "No ADR or rule changed",
  "One fix",
];
export const SMALL_CHANGE = ["Decided", "One PR", "Inside the decisions", "Nothing broken"];
// why: a class is counted across weeks (escaped-bugs.mjs --count), so it is one of a fixed list.
export const ESCAPED_CLASSES = [
  "surface",
  "fake",
  "combination",
  "fix-incomplete",
  "fix-regressed",
  "docs",
  "race",
  "platform",
  "other",
];
export const ESCAPED_STAGES = ["spec", "tests", "review", "triage", "none"];
const SEEN_ON = /^Seen on: (device|tool output|fakes)(?![\w-])/;
const CASE = /\b(?:pinned: \S|not a defect: \S|split: #\d+)/;
const SITE = /\b(?:in this fix|filed: #\d+|unaffected: \S)/;
const FACT = /^- (.+?): (yes|no\s+[—–-]\s+(\S.*))$/;

// why: the first lines name what a body is; the first kind whose `at` holds checks it.
const KINDS = [
  { at: (filled) => /^## Handoff\s*$/.test(filled[0] ?? ""), check: handoff },
  { at: isTriageReport, check: triage },
  { at: (filled) => (filled[0] ?? "").startsWith("Spec updated:"), check: specUpdated },
  { at: (filled) => /^## Review notes\s*$/.test(filled[0] ?? ""), check: reviewNotes },
  { at: (filled) => /^## Escaped\s*$/.test(filled[0] ?? ""), check: escaped },
];

export function bodyDefects(raw) {
  const text = String(raw ?? "").replace(/\r/g, "");
  const lines = withoutCode(text).split("\n");
  const filled = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const defects = [];
  const answer = /^## Answer\s*$/.test(filled[0] ?? "") && filled.at(-1) === RELAYED;
  if (!answer && !FOOTER.test(filled.at(-1) ?? "")) {
    defects.push(
      "Every body and comment an agent writes ends with the line `*Written by an agent.*` (delivery rule 12): add it as the last line.",
    );
  }
  const kind = KINDS.find((k) => k.at(filled));
  return kind === undefined ? defects : [...defects, ...kind.check(lines, filled)];
}

export function fastTrackFacts(raw) {
  const text = String(raw ?? "").replace(/\r/g, "");
  const filled = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (!isTriageReport(filled)) return null;
  const lines = (section(withoutCode(text).split("\n"), "Fast track") ?? [])
    .map((l) => l.trim())
    .filter((l) => l !== "" && !FOOTER.test(l));
  const facts = lines.map((l) => FACT.exec(l));
  if (facts.some((f) => f === null)) return [];
  return facts.map((f) => ({ name: f[1], yes: f[2] === "yes", why: f[3] ?? "" }));
}

export function smallChangeFacts(raw) {
  const lines = section(
    withoutCode(String(raw ?? "").replace(/\r/g, "")).split("\n"),
    "Small change",
  );
  if (lines === null) return null;
  const facts = lines
    .map((l) => l.trim())
    .filter((l) => l !== "" && !FOOTER.test(l))
    .map((l) => FACT.exec(l));
  if (facts.some((f) => f === null)) return [];
  return facts.map((f) => ({ name: f[1], yes: f[2] === "yes", why: f[3] ?? "" }));
}

export function writtenByAgent(raw) {
  const filled = String(raw ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return FOOTER.test(filled.at(-1) ?? "");
}

function isTriageReport(filled) {
  const [first = "", second = ""] = filled;
  const report = (l) => /^## Reproduction\s*$/.test(l);
  return report(first) || (/^Supersedes the report above\.?$/.test(first) && report(second));
}

function specUpdated(_, filled) {
  if (filled.filter((l) => !FOOTER.test(l)).length <= 1) return [];
  return [
    'A "Spec updated" comment is one line and the footer (delivery rule 12): say in that line which sections moved.',
  ];
}

// why: a label is a heading, emphasised or followed by a colon; prose may start "Done when".
const HANDOFF_LABEL =
  /^(?:- )?(#{2,6}\s+)?(\*\*|__|\*|_)?(Done|Not done|Findings|Blocked on)(?:\*\*|__|\*|_)?(:)?(?:\*\*|__)?(?=\s|$)/;

function handoffLabels(lines) {
  const found = [];
  lines.forEach((l, at) => {
    const label = HANDOFF_LABEL.exec(l.trim());
    if (label === null || !(label[1] || label[2] || label[4])) return;
    found.push({ name: label[3], at, rest: l.trim().slice(label[0].length) });
  });
  return found;
}

export function handoffPart(raw, name) {
  const lines = withoutCode(String(raw ?? "").replace(/\r/g, "")).split("\n");
  const labels = handoffLabels(lines);
  const at = labels.findIndex((l) => l.name === name);
  if (at === -1) return null;
  const end = labels[at + 1]?.at ?? lines.length;
  return [labels[at].rest, ...lines.slice(labels[at].at + 1, end)]
    .map((l) => l.trim().replace(/^[-*] /, ""))
    .filter((l) => l !== "" && !FOOTER.test(l))
    .join(" ");
}

function handoff(lines) {
  const found = handoffLabels(lines).map((l) => l.name);
  const out = [];
  if (found.join("|") !== HANDOFF.join("|")) {
    out.push(
      `A \`## Handoff\` has four parts, once each and in this order: Done, Not done, Findings, Blocked on (delivery rule 2); this one has ${found.length === 0 ? "none" : found.join(", ")}.`,
    );
  }
  const words = countWords(lines);
  if (words > 150) {
    out.push(
      `This handoff is ${words} words outside code; the budget is 150 (delivery rule 12): cut it.`,
    );
  }
  return out;
}

const TRIAGE_RULES = [
  {
    when: (lines) => {
      const headings = lines.flatMap((l) => /^##\s+(.+?)\s*$/.exec(l)?.slice(1) ?? []);
      const expected = headings.at(-1) === "Side findings" ? [...TRIAGE, "Side findings"] : TRIAGE;
      return headings.join("|") !== expected.join("|");
    },
    reason: () =>
      "A triage report has the sections Reproduction, Cases, Root cause, Same cause elsewhere, Simplest fix, Alternatives rejected, Risk, Fast track and, when there are any, Side findings, in that order (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(lines, "Reproduction", (body) => !body.some((l) => SEEN_ON.test(l.trim()))),
    reason: () =>
      "Reproduction holds a line that starts `Seen on: device`, `Seen on: tool output` or `Seen on: fakes`, those words exactly, with the detail after them in brackets (delivery rule 8): the merge gate reads it.",
  },
  {
    when: (lines) =>
      sectionHas(
        lines,
        "Reproduction",
        (body) => !body.some((l) => /^Commit [0-9a-f]{7,40}\.?$/.test(l.trim())),
      ),
    reason: () =>
      "Reproduction holds a line `Commit <sha>.`, the commit the report's lines were read at (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(lines, "Cases", (body) => {
        const bullets = body.filter((l) => /^\s*[-*] /.test(l));
        return bullets.length === 0 || bullets.some((l) => !CASE.test(l));
      }),
    reason: () =>
      "Cases holds one bullet per command, input or symptom the reporter stated, each ending `pinned: <test and row>`, `not a defect: <why>` or `split: #<n>` (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(
        lines,
        "Same cause elsewhere",
        (body) =>
          !body.some((l) => /^Searched: \S/.test(l.trim())) ||
          body.filter((l) => /^\s*[-*] /.test(l)).some((l) => !SITE.test(l)),
      ),
    reason: () =>
      "Same cause elsewhere holds a line `Searched: <pattern> → <n> hits`, then one bullet per other site of the cause, each `in this fix`, `filed: #<n>` or `unaffected: <why>` (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(lines, "Root cause", (body) => !/\S+\.\w+:\d+/.test(body.join("\n"))),
    reason: () => "The Root cause names the file and line, as `path:line` (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(
        lines,
        "Alternatives rejected",
        (body) => body.filter((l) => l.trim() !== "").length > 3,
      ),
    reason: () =>
      "Alternatives rejected holds at most three lines, one per alternative (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(lines, "Risk", (body) => body.filter((l) => /^\s*[-*] /.test(l)).length > 3),
    reason: () => "Risk holds at most three bullets (delivery rule 8).",
  },
  {
    when: (lines) =>
      sectionHas(lines, "Fast track", (body) => {
        const facts = body.map((l) => l.trim()).filter((l) => l !== "" && !FOOTER.test(l));
        return (
          facts.some((l) => !FACT.test(l)) ||
          facts.map((l) => FACT.exec(l)[1]).join("|") !== FAST_TRACK.join("|")
        );
      }),
    reason: () =>
      `Fast track holds these five lines, in this order, each \`- <name>: yes\` or \`- <name>: no — <why>\`: ${FAST_TRACK.join(", ")} (delivery rule 17).`,
  },
  {
    when: (lines) => countWords(reportProse(lines)) > 300,
    reason: (lines) =>
      `This report is ${countWords(reportProse(lines))} words outside code and Fast track; the budget is 300 (delivery rule 12): cut it.`,
  },
];

// why: the Fast track lines are fixed and the two lists grow with the report's cases and the
// cause's sites, so they stay outside the budget, as a PR's checklist does.
const UNBUDGETED = ["Cases", "Same cause elsewhere", "Fast track"];

function reportProse(lines) {
  let inside = false;
  return lines.filter((l) => {
    const heading = /^##\s+(.+?)\s*$/.exec(l);
    if (heading !== null) inside = UNBUDGETED.includes(heading[1]);
    return !inside;
  });
}

function triage(lines) {
  return TRIAGE_RULES.filter((r) => r.when(lines)).map((r) => r.reason(lines));
}

function escaped(lines) {
  const value = (name) =>
    lines.flatMap((l) => new RegExp(`^${name}: (.+?)\\s*$`).exec(l.trim())?.slice(1) ?? [])[0];
  const out = [];
  if (value("Origin") === undefined) {
    out.push(
      "An `## Escaped` comment holds a line `Origin: #<pr> <what it was>`, or `Origin: unknown`.",
    );
  }
  if (!ESCAPED_CLASSES.includes(value("Class"))) {
    out.push(
      `An \`## Escaped\` comment holds \`Class:\` with one of ${ESCAPED_CLASSES.join(", ")}.`,
    );
  }
  if (!ESCAPED_STAGES.includes(value("Missed by"))) {
    out.push(
      `An \`## Escaped\` comment holds \`Missed by:\` with one of ${ESCAPED_STAGES.join(", ")}.`,
    );
  }
  return out;
}

function sectionHas(lines, name, test) {
  const body = section(lines, name);
  return body !== null && test(body);
}

function reviewNotes(lines) {
  let inBullet = false;
  for (const l of lines) {
    if (l.trim() === "" || FOOTER.test(l.trim())) inBullet = false;
    else if (/^\s*[-*] /.test(l)) inBullet = true;
    else if (inBullet) {
      return [
        "In `## Review notes` each note is one bullet on one line (delivery rule 12): join or cut the line that continues a bullet.",
      ];
    }
  }
  return [];
}

function section(lines, name) {
  const at = lines.findIndex((l) => new RegExp(`^##\\s+${name}\\s*$`).test(l));
  if (at === -1) return null;
  const end = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  return lines.slice(at + 1, end === -1 ? lines.length : end);
}

function countWords(lines) {
  return lines
    .filter((l) => !/^#{1,6}\s/.test(l) && !FOOTER.test(l.trim()))
    .reduce((sum, l) => sum + l.split(/\s+/).filter((w) => /\w/.test(w)).length, 0);
}

function withoutCode(text) {
  let inside = false;
  return text
    .split("\n")
    .map((l) => {
      if (/^\s*(```|~~~)/.test(l)) {
        inside = !inside;
        return "";
      }
      return inside ? "" : l;
    })
    .join("\n");
}
