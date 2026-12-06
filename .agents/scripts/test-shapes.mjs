// The whole-file half of the test lint: `test-lint.mjs` calls `shapeFindings` and prints what it
// returns. Each `.agents/test-shapes/*.yml` file is one ast-grep rule for a shape of test code that
// passes on an idle machine and fails on a busy one (testing rule 5); the rule's `files` and
// `ignores` say which test files and test helpers it reads, and its `message` what to write
// instead. A rule is written once, for `.ts`; this runs it over `.tsx` too.
//
// A finding is excused by a comment with `why:` on the lines directly above its first line.
// Findings that predate a rule are counted per rule and file in `.agents/test-shapes/known.json`,
// and that list only shrinks:
//
//   more findings in a file than it lists      each finding of the file prints, `path:line: message`
//   fewer findings than it lists               the entry is lowered, or removed at none
//   a rule's total above the total at <base>   the list grew: fix the finding or say why above it
//
// With <files> (the commit hook) only those files are read, unless one of them is a rule or the
// list itself; with none, every file under src/, e2e/, ui/ and packages/. The rules and the list
// are read from the working directory, so a tree without `.agents/test-shapes/` has no findings.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RULES = ".agents/test-shapes";
const KNOWN = `${RULES}/known.json`;
const ROOTS = ["src", "e2e", "ui", "packages"];
// why: node_modules/.bin holds a .cmd shim on Windows, which spawn cannot start; the package's
// own copy of the binary starts the same everywhere.
const AST_GREP = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "node_modules",
  "@ast-grep",
  "cli",
  process.platform === "win32" ? "ast-grep.exe" : "ast-grep",
);

export function shapeFindings({ base, files }) {
  if (!existsSync(RULES)) return [];
  const rules = readdirSync(RULES)
    .filter((name) => name.endsWith(".yml"))
    .sort()
    .map((name) => readFileSync(path.join(RULES, name), "utf8"));
  const whole = files.length === 0 || files.some((file) => file.startsWith(`${RULES}/`));
  const targets = (whole ? ROOTS : files).filter((target) => existsSync(target));
  const found = targets.length === 0 || rules.length === 0 ? [] : unexcused(scan(rules, targets));
  const known = existsSync(KNOWN) ? JSON.parse(readFileSync(KNOWN, "utf8")) : {};
  return [
    ...againstKnown(found, known, whole ? null : new Set(targets)),
    ...grownSince(base, known),
  ];
}

// why: ast-grep reads a `.tsx` file only with a rule whose language is Tsx, so each rule gets a
// twin; the twin's id ends in `-tsx`, which `scan` takes off again.
function scan(rules, targets) {
  const twins = rules.map((rule) =>
    rule.replace(/^id: (\S+)/m, "id: $1-tsx").replace(/^language: TypeScript/m, "language: Tsx"),
  );
  const result = spawnSync(
    AST_GREP,
    ["scan", "--inline-rules", [...rules, ...twins].join("\n---\n"), "--json=stream", ...targets],
    { encoding: "utf8", maxBuffer: 1 << 28 },
  );
  // why: ast-grep exits 1 when a rule of severity error matched, which is a result, not a failure.
  if (result.error !== undefined || (result.status !== 0 && result.status !== 1)) {
    throw new Error(`ast-grep failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line))
    .map((match) => ({
      rule: match.ruleId.replace(/-tsx$/, ""),
      path: match.file.replaceAll("\\", "/").replace(/^\.\//, ""),
      line: match.range.start.line + 1,
      message: match.message.replace(/\s+/g, " ").trim(),
    }));
}

function unexcused(matches) {
  const lines = new Map();
  const linesOf = (file) => {
    if (!lines.has(file)) lines.set(file, readFileSync(file, "utf8").split("\n"));
    return lines.get(file);
  };
  return matches.filter((match) => !saysWhyAbove(linesOf(match.path), match.line - 1));
}

// why: only the comment that ends on the line right above counts, whichever of its lines says why.
function saysWhyAbove(lines, index) {
  for (let i = index - 1; i >= 0; i--) {
    const text = lines[i].trim();
    if (!/^(?:\/\/|\/\*|\*)/.test(text)) return false;
    if (/\bwhy:/i.test(text)) return true;
  }
  return false;
}

// why: <read> is the set of files this run read, or null when it read them all; a listed file a
// partial run did not read is left for the whole run to judge.
function againstKnown(found, known, read) {
  const counts = new Map();
  for (const finding of found) {
    const key = `${finding.rule}\n${finding.path}`;
    counts.set(key, [...(counts.get(key) ?? []), finding]);
  }
  const listed = Object.entries(known).flatMap(([rule, files]) =>
    Object.keys(files).map((file) => `${rule}\n${file}`),
  );
  const out = [];
  for (const key of [...new Set([...counts.keys(), ...listed])].sort()) {
    const [rule, file] = key.split("\n");
    if (read !== null && !read.has(file)) continue;
    const now = counts.get(key) ?? [];
    const then = known[rule]?.[file] ?? 0;
    if (now.length > then) {
      out.push(...now.map((finding) => `${file}:${finding.line}: ${finding.message}`));
      if (then > 0) {
        out.push(
          `${file}: ${now.length} findings of ${rule} above, ${then} of them known (${KNOWN}): one is new`,
        );
      }
    } else if (now.length < then) {
      out.push(
        `${KNOWN}: ${file} has ${now.length} of ${rule} now, not ${then}: ${now.length === 0 ? "remove its entry" : "lower its count"}, the list only shrinks`,
      );
    }
  }
  return out;
}

function grownSince(base, known) {
  const before = knownAt(base);
  if (before === null) return [];
  return Object.keys(known)
    .filter((rule) => total(known[rule]) > total(before[rule] ?? {}))
    .map(
      (rule) =>
        `${KNOWN}: ${rule} lists ${total(known[rule])} findings, ${total(before[rule] ?? {})} at ${base}: the list only shrinks; fix the new finding, or say why it is right in a "why:" comment above it`,
    );
}

function total(files) {
  return Object.values(files).reduce((sum, count) => sum + count, 0);
}

// why: the list as the branch found it, at the commit it left <base>; null when there was none,
// which is the change that adds the first rule.
function knownAt(base) {
  try {
    const git = (args) =>
      execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const from = git(["merge-base", base, "HEAD"]).trim();
    return JSON.parse(git(["show", `${from}:${KNOWN}`]));
  } catch {
    return null;
  }
}
