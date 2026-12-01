// The code and test lines a PR's own commits changed between two of its commits, for
// report-guard.mjs: `semanticLines({ cwd, previous, head, base })` is their number by path, or
// null when git cannot tell. Left out, as a reviewer reads those alone (REVIEW.md "Synthesis and
// convergence"): what a merge or `base` brought in, Markdown, blank and comment lines, the
// lockfile, a moved file, and a line whose only change is the number in a timeout, retry or
// protocol value (protocol-bump-check.mjs checks the last).
import { execFileSync } from "node:child_process";

const NUMBER_ONLY = /timeout|retr(?:y|ies)|_MS\b|\bPROTOCOL_VERSION_RANGE\b/i;
const CODE_COMMENT = /^(?:\/\/|\/\*|\*(?:\s|\/|$)|\{\/\*)/;
const HASH_COMMENT = /^#(?!!)/;
const HASH_FILE = /\.(?:sh|bash|ya?ml)$/;
const UNREAD = /\.mdx?$|(?:^|\/)pnpm-lock\.yaml$/;

export function semanticLines({ cwd, previous, head, base }) {
  let log;
  try {
    const range = [head, `^${previous}`, `^${base}`];
    const args = ["log", "--no-merges", "--format=", "-p", "-U0", "-M", "--no-color"];
    const options = {
      cwd,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    };
    log = execFileSync(
      "git",
      [...args, "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ...range],
      options,
    );
  } catch {
    return null;
  }
  const found = {};
  for (const { path, removed, added } of hunks(log)) {
    const lines = [read(path, removed), read(path, added)];
    if (UNREAD.test(path) || onlyNumbers(...lines)) continue;
    found[path] = (found[path] ?? 0) + lines.flat().length;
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
    } else if (hunk !== null && line.startsWith("-")) hunk.removed.push(line.slice(1).trim());
    else if (hunk !== null && line.startsWith("+")) hunk.added.push(line.slice(1).trim());
  }
  return all;
}

const read = (path, lines) =>
  lines.filter((l) => l !== "" && !(HASH_FILE.test(path) ? HASH_COMMENT : CODE_COMMENT).test(l));

const onlyNumbers = (removed, added) =>
  removed.length === added.length &&
  removed.every((l, i) => NUMBER_ONLY.test(l) && withoutNumbers(l) === withoutNumbers(added[i]));

const withoutNumbers = (line) => line.replace(/\b\d[\d_]*\b/g, "0");
