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
//
// When ast-grep is not installed, does not start or cannot read a rule, no shape was checked: the
// reason prints on stderr and the exit code is 2, not the 1 of a finding.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const RULES = ".agents/test-shapes";
const KNOWN = `${RULES}/known.json`;
const ROOTS = ["src", "e2e", "ui", "packages"];

// why: the binary is taken from the platform's own package (`@ast-grep/cli-win32-x64-msvc`, ...),
// where every install puts it. The copy inside `@ast-grep/cli` is written by that package's
// postinstall script, which CI's `pnpm install --ignore-scripts` never runs: on Windows there is
// then no `ast-grep.exe` to start, and node_modules/.bin holds a .cmd shim spawn cannot start.
// `resolveBinaryPath` is what the package's own `ast-grep` entry file finds the binary with.
function astGrep() {
  let found;
  try {
    found = createRequire(import.meta.url)("@ast-grep/cli/postinstall.js").resolveBinaryPath();
  } catch (error) {
    failed(`${error.message.split("\n")[0]}: run pnpm install`);
  }
  if (found === null) {
    failed(
      `node_modules holds no ast-grep binary for ${process.platform} ${process.arch}: run pnpm install, optional dependencies included`,
    );
  }
  return found;
}

function failed(reason) {
  console.error(`test-shapes: ast-grep failed, so no shape was checked: ${reason}`);
  process.exit(2);
}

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
  const binary = astGrep();
  const result = spawnSync(
    binary,
    ["scan", "--inline-rules", [...rules, ...twins].join("\n---\n"), "--json=stream", ...targets],
    { encoding: "utf8", maxBuffer: 1 << 28 },
  );
  // why: ast-grep exits 1 when a rule of severity error matched, which is a result, not a failure.
  if (result.error !== undefined) failed(`${binary}: ${result.error.message}`);
  if (result.status !== 0 && result.status !== 1) {
    failed(`${binary} exited ${result.status ?? result.signal}\n${result.stderr.trim()}`);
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
  const byFile = Map.groupBy(found, (finding) => `${finding.rule}\n${finding.path}`);
  const listed = Object.entries(known).flatMap(([rule, files]) =>
    Object.keys(files).map((file) => `${rule}\n${file}`),
  );
  return [...new Set([...byFile.keys(), ...listed])].sort().flatMap((key) => {
    const [rule, file] = key.split("\n");
    if (read !== null && !read.has(file)) return [];
    return judged(rule, file, byFile.get(key) ?? [], known[rule]?.[file] ?? 0);
  });
}

function judged(rule, file, now, then) {
  if (now.length > then) {
    const lines = now.map((finding) => `${file}:${finding.line}: ${finding.message}`);
    const count = `${file}: ${now.length} findings of ${rule} above, ${then} of them known (${KNOWN}): one is new`;
    return then > 0 ? [...lines, count] : lines;
  }
  if (now.length === then) return [];
  const fix = now.length === 0 ? "remove its entry" : "lower its count";
  return [
    `${KNOWN}: ${file} has ${now.length} of ${rule} now, not ${then}: ${fix}, the list only shrinks`,
  ];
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
