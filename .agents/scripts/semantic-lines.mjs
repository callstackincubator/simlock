// The code and test lines a PR's own commits changed between two of its commits, for
// report-guard.mjs: `semanticLines({ cwd, previous, head, base })` is their number by path, or
// null when git cannot tell. Left out, as a reviewer reads those alone (REVIEW.md "Synthesis and
// convergence"): what `base` brought in, a merge that keeps both sides, Markdown, blank and
// comment lines, the lockfile, a moved file, a line that only sets a timeout, a retry or an `_MS`
// value to another number, and the protocol range (protocol-bump-check.mjs checks that one).
//
// It reads lines, not syntax, so what it cannot tell apart it counts: a comment in a file that is
// neither a script, shell nor YAML, and one whose lines start with no mark. It misses code whose
// line starts with a comment's mark: text in a template string or a heredoc, a `* b` continuation.
import { execFileSync } from "node:child_process";

const NUMBER_SET =
  /^\s*(?:export )?(?:const )?["']?\w*(?:[Tt]imeout|TIMEOUT|[Rr]etr(?:y|ies)|RETR(?:Y|IES)|_MS\b)\w*["']?\s*[:=]\s*[\d_]+[,;]?$/;
const PROTOCOL_SET = /^export const PROTOCOL_VERSION_RANGE\b.*\{ min: \d+, max: \d+ \};$/;
const COMMENT = [
  [
    /\.(?:[cm]?[jt]sx?|swift|kt|java)$/,
    /^(?:\/\/|\{?\/\*(?:(?!\*\/).)*(?:\*\/\}?)?$|\*(?:\s|$)|\*\/$)/,
  ],
  [/\.(?:sh|bash|ya?ml)$/, /^#(?!!)/],
];
const UNREAD = /\.mdx?$|(?:^|\/)pnpm-lock\.yaml$/;
const CONFLICT = /^(?:<{7}|={7}|>{7}|\|{7})(?:\s|$)/;

export function semanticLines({ cwd, previous, head, base }) {
  let log;
  try {
    // why: a merge's remerge-diff is what its author changed beside what git merged.
    const how = ["--remerge-diff", "--format=", "-p", "-U0", "-M", "--no-color", "--no-ext-diff"];
    const prefixes = ["--src-prefix=a/", "--dst-prefix=b/"];
    const range = [head, `^${previous}`, `^${base}`];
    const options = { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: "pipe" };
    log = execFileSync(
      "git",
      ["-c", "merge.conflictStyle=merge", "log", ...how, ...prefixes, ...range],
      options,
    );
  } catch {
    return null;
  }
  const found = {};
  for (const { path, removed, added } of hunks(log)) {
    if (UNREAD.test(path) || onlyNumbers(removed, added)) continue;
    const lines = codeLines(path, removed, added);
    if (lines.length > 0) found[path] = (found[path] ?? 0) + lines.length;
  }
  return found;
}

// why: a removed line that starts with `--` prints as `---`, so a file header counts as one only
// before the file's first hunk.
function hunks(log) {
  const all = [];
  let path = "";
  let hunk = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("diff --git ")) {
      path = line.slice(line.lastIndexOf(" b/") + 3);
      hunk = null;
    } else if (line.startsWith("@@ ")) {
      hunk = { path, removed: [], added: [] };
      all.push(hunk);
    } else if (hunk !== null && line.startsWith("-")) {
      if (!CONFLICT.test(line.slice(1))) hunk.removed.push(line.slice(1));
    } else if (hunk !== null && line.startsWith("+")) hunk.added.push(line.slice(1));
  }
  return all;
}

// why: a side that opens a block comment the other does not turns the code after it on or off.
function codeLines(path, removed, added) {
  const comment = COMMENT.find(([file]) => file.test(path))?.[1];
  const lines = [...removed, ...added]
    .map((l) => l.trim())
    .filter((l) => l !== "" && !PROTOCOL_SET.test(l));
  if (comment === undefined || opened(removed) !== opened(added)) return lines;
  return lines.filter((l) => !comment.test(l));
}

// why: only a line that starts with a mark opens or ends a block; `src/*.ts` in a comment does not.
const opened = (lines) => {
  const marks = lines.map((l) => l.trim());
  const opens = marks.filter((l) => /^\{?\/\*/.test(l) && !l.includes("*/"));
  return opens.length - marks.filter((l) => l.startsWith("*") && l.includes("*/")).length;
};

const onlyNumbers = (removed, added) =>
  removed.length === added.length &&
  removed.every((l, i) => NUMBER_SET.test(l) && withoutNumbers(l) === withoutNumbers(added[i]));

const withoutNumbers = (line) => line.replace(/\b\d[\d_]*\b/g, "0");
