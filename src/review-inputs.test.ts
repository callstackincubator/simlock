import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fakeCommandEnv, scriptCommand, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "review-inputs.sh",
);

// why: the fake answers repo-scoped REST only, as a cloud session's proxy does, and runs each
// `-q` filter through jq, so the script's own filters decide what it sees.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const github = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FILE, "utf8"));
const args = process.argv.slice(2);
const fail = () => {
  process.stderr.write("fake gh: unexpected: " + args.join(" ") + "\\n");
  process.exit(9);
};
if (args[0] === "api" && args[1] === "graphql" && args.includes("number=7")) {
  if (github.threads === null) {
    process.stderr.write("gh: Bad credentials (HTTP 401)\\n");
    process.exit(1);
  }
  const reviewThreads = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: github.threads };
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads } } } }));
  process.exit(0);
}
if (args[0] !== "api" || args[1] !== "-X" || args[2] !== "GET") fail();
const fields = {};
let filter;
for (let i = 4; i < args.length; i += 2) {
  if (args[i] === "-f") fields[args[i + 1].split("=")[0]] = args[i + 1].split("=")[1];
  else if (args[i] === "-q") filter = args[i + 1];
  else fail();
}
let value = github[args[3]];
if (value === undefined) fail();
if (args[3].endsWith("/comments")) {
  const page = Number(fields.page);
  if (fields.per_page !== "100" || !(page >= 1)) fail();
  value = value.slice((page - 1) * 100, page * 100);
}
process.stdout.write(execFileSync("jq", ["-r", filter], { input: JSON.stringify(value), encoding: "utf8" }));
`;

let root: string;
let work: string;

function git(cwd: string, ...args: string[]) {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "review-inputs-"));
  const origin = join(root, "o", "r.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare");
  work = join(root, "work");
  mkdirSync(join(work, "docs", "internal", "adr"), { recursive: true });
  mkdirSync(join(work, "docs", "internal", "agent-rules"), { recursive: true });
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "docs", "internal", "adr", "README.md"), "# ADRs\n");
  writeFileSync(join(work, "docs", "internal", "agent-rules", "always-in-scope.md"), "# Scope\n");
  git(work, "init", "-q", "-b", "main");
  mkdirSync(join(work, ".agents", "briefs"), { recursive: true });
  writeFileSync(join(work, ".agents", "briefs", "review-code.md"), "legacy lens\n");
  writeFileSync(join(work, "docs", "internal", "REVIEW.md"), "legacy protocol\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "chore: legacy instructions");
  git(work, "rm", "-qr", ".agents/briefs", "docs/internal/REVIEW.md");
  const review = join(work, ".agents", "skills", "review");
  const tests = join(work, ".agents", "skills", "write-tests");
  mkdirSync(join(review, "references"), { recursive: true });
  mkdirSync(tests);
  writeFileSync(join(review, "REVIEW.md"), "base protocol\n");
  writeFileSync(join(review, "references", "review-code.md"), "base lens\n");
  writeFileSync(join(tests, "SKILL.md"), "## Tests agents run\nbase commands\n## Never\nother\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "chore: base");
  git(work, "checkout", "-q", "-b", "bug/12");
  writeFileSync(join(review, "REVIEW.md"), "candidate protocol\n");
  writeFileSync(join(review, "references", "review-code.md"), "candidate lens\n");
  writeFileSync(join(tests, "SKILL.md"), "## Tests agents run\ncandidate commands\n");
  writeFileSync(join(work, "src", "a.test.ts"), "test\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "test: red");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main", "bug/12:refs/pull/7/head");
});

const comment = (body: string) => ({ body });
const plain = (n: number) => Array.from({ length: n }, (_, i) => comment(`Comment ${i}.`));

// why: a review thread as GraphQL answers it; null for the list is a read GitHub refuses.
const botThread = (path: string) => ({
  id: `T-${path}`,
  isResolved: false,
  isOutdated: false,
  path,
  line: 3,
  originalLine: 3,
  comments: { nodes: [{ author: { login: "coderabbitai" }, body: "Finding." }] },
});

function inputs(
  issue: object,
  comments: readonly { body: string }[],
  previous?: string,
  base = "main",
  head = "bug/12",
  threads: readonly object[] | null = [],
  replay: NodeJS.ProcessEnv = {},
  repos: object = {},
  body: string | null = null,
) {
  const file = join(mkdtempSync(join(root, "gh-")), "github.json");
  writeFileSync(
    file,
    JSON.stringify({
      "repos/o/r/pulls/7": {
        head: { ref: head, ...("head" in repos ? { repo: repos.head } : {}) },
        base: { ref: base, ...("base" in repos ? { repo: repos.base } : {}) },
        body,
      },
      "repos/o/r/issues/12": issue,
      "repos/o/r/issues/12/comments": comments,
      "repos/o/r/issues/5": { body: "Feature\r\nfive." },
      "repos/o/r/issues/602": FEATURE,
      threads,
    }),
  );
  writeFakeCommand(dirname(file), "gh", FAKE_GH);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...fakeCommandEnv(dirname(file)),
    FAKE_GH_FILE: file,
    TMPDIR: root,
    ...replay,
  };
  delete env.GH_REPO;
  const stdout = execFileSync(
    ...scriptCommand(SCRIPT, ["7", ...(previous === undefined ? [] : [previous])]),
    {
      cwd: work,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const out = stdout.trim().split("\n").at(-1) ?? "";
  const read = (name: string) =>
    existsSync(join(out, name)) ? readFileSync(join(out, name), "utf8") : null;
  return { read, out };
}

const FEATURE = {
  body: "Feature 602.",
  labels: [{ name: "feature:planned" }],
  parent_issue_url: null,
};
const BUG = { body: "The bug.", labels: [{ name: "bug:ready" }], parent_issue_url: null };

describe("review-inputs.sh over repo-scoped REST", { timeout: 30_000 }, () => {
  it("builds inputs for a PR from this repository's own branch, and refuses one from a fork or from a fork that is gone", () => {
    const ours = { full_name: "o/r" };
    const from = (head: object | null) =>
      inputs(BUG, [], undefined, "main", "bug/12", [], {}, { head, base: ours });

    const snapshot = from(ours);
    expect(snapshot.read("commit")).toMatch(/^[0-9a-f]{40}\n$/);
    expect(snapshot.read("review-protocol.md")).toBe("base protocol\n");
    expect(snapshot.read("briefs/review-code.md")).toBe("base lens\n");
    expect(snapshot.read("test-commands.md")).toBe("## Tests agents run\nbase commands\n");
    const lens = (round: number) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [join(dirname(SCRIPT), "assignment.mjs"), "code-reviewer", "--route", "claude"],
          {
            input: `pr: 7\nround: ${round}\ninputs: ${snapshot.out}\nworktree: ${work}\nlens: both`,
            encoding: "utf8",
            stdio: "pipe",
          },
        ),
      );
    const worker = lens(1);
    expect(worker).toMatchObject({ agent: "general-purpose", model: "opus", effort: "high" });
    expect(worker.prompt.join("\n")).toContain(`${snapshot.out}/briefs/review-code.md`);
    expect(() => lens(2)).toThrow(/review-later-round.md/);
    expect(() => from({ full_name: "guest/r" })).toThrow(
      /PR 7 comes from guest\/r: no review runs on an outside commit/,
    );
    expect(() => from(null)).toThrow(/PR 7 comes from a deleted fork/);
  });

  it("writes the issue the branch names, and its parent from parent_issue_url", () => {
    const parented = { ...BUG, parent_issue_url: "https://api.github.com/repos/o/r/issues/5" };
    const result = inputs(parented, []);
    expect(result.read("issue.md")).toBe("The bug.\n");
    expect(result.read("feature.md")).toBe("Feature\nfive.\n");
    expect(inputs(BUG, []).read("feature.md")).toBeNull();
  });

  it("writes the feature as issue.md for a feature/<N>-adr branch and a feature/<N>-adr-<suffix> one", () => {
    expect(inputs(BUG, [], undefined, "main", "feature/602-adr").read("issue.md")).toBe(
      "Feature 602.\n",
    );
    expect(inputs(BUG, [], undefined, "main", "feature/602-adr-amend").read("issue.md")).toBe(
      "Feature 602.\n",
    );
  });

  it("lists in stale-refs.txt the lines holding a word the issue's Retired words section names", () => {
    const retiring = { ...BUG, body: "The bug.\n\n### Retired words\n\n- `test`: renamed\n" };

    expect(inputs(retiring, []).read("stale-refs.txt")).toBe(
      "word test (retired by the spec)\n  src/a.test.ts:1:test\n",
    );
    expect(inputs(BUG, []).read("stale-refs.txt")).toBe(
      "(the sweep found no line naming anything the diff removed)\n",
    );
  });

  it("takes the last triage report across pages of comments, page 2 included", () => {
    const comments = [
      ...plain(99),
      comment("## Simplest fix\nold"),
      comment("## Simplest fix\nnew"),
      comment("Thanks."),
    ];
    expect(inputs(BUG, comments).read("triage.md")).toBe("## Simplest fix\nnew\n");
  });

  it("keeps page 1's triage report when page 2 has none", () => {
    const comments = [...plain(99), comment("## Simplest fix\nold"), comment("Thanks.")];
    expect(inputs(BUG, comments).read("triage.md")).toBe("## Simplest fix\nold\n");
  });

  it("puts every Decision comment of a bug after the triage report in triage.md, page 2 included", () => {
    const comments = [
      ...plain(98),
      comment("## Reproduction\nred\n\n## Simplest fix\na flat 2 s"),
      comment("## Decision\n\nA tenth of the age instead."),
      comment("Thanks."),
      comment("## Decision taken\n\nNot a decision to follow."),
      comment("## Decision\n\nFollow-up: capped at 2 s."),
    ];
    expect(inputs(BUG, comments).read("triage.md")).toBe(
      "## Reproduction\nred\n\n## Simplest fix\na flat 2 s\n" +
        "\n## Decision\n\nA tenth of the age instead.\n" +
        "\n## Decision\n\nFollow-up: capped at 2 s.\n",
    );
  });

  it("writes no triage.md for a bug with no triage report", () => {
    expect(inputs(BUG, plain(3)).read("triage.md")).toBeNull();
    expect(inputs(BUG, [comment("## Simplest fix\nold")]).read("triage.md")).not.toBeNull();
  });
  it("rejects unavailable or non-ancestor previous commits instead of losing the fix delta", () => {
    expect(() => inputs(BUG, [], "deadbeef")).toThrow(/previous commit/);
    git(work, "checkout", "-q", "-b", "unrelated", "main");
    writeFileSync(join(work, "unrelated.md"), "other branch");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "docs: unrelated");
    const other = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();
    git(work, "checkout", "-q", "bug/12");
    expect(() => inputs(BUG, [], other)).toThrow(/ancestor/);
  });

  it("puts in tests-after-red.patch every later change to a file a test: commit wrote, but not a later test: commit that only adds", () => {
    git(work, "checkout", "-q", "-b", "cycles", "bug/12");
    const commit = (subject: string, path: string, text: string) => {
      writeFileSync(join(work, path), text);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", subject);
    };
    commit("test: one", "src/c.test.ts", "assert one exact\n");
    commit("feat: one", "src/c.ts", "one\n");
    commit("test: two", "src/c.test.ts", "assert one exact\nassert two\n");
    commit("feat: two", "src/c.test.ts", "assert one loose\nassert two\n");
    commit("test: three", "src/c.test.ts", "assert one loose\nassert three\n");
    git(work, "push", "-q", "-f", "origin", "cycles:refs/pull/7/head");

    const patch = inputs(BUG, []).read("tests-after-red.patch") ?? "";

    git(work, "push", "-q", "-f", "origin", "bug/12:refs/pull/7/head");
    git(work, "checkout", "-q", "bug/12");
    expect(patch).toContain("feat: two");
    expect(patch).toContain("-assert one exact");
    expect(patch).toContain("+assert one loose");
    expect(patch).toContain("test: three");
    expect(patch).toContain("-assert two");
    expect(patch).not.toContain("test: two");
    expect(patch).not.toContain("feat: one");
  });

  it("pins the actual stacked base and limits fix.patch to changes since previous", () => {
    git(work, "branch", "stack-base", "bug/12");
    const previous = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();
    writeFileSync(join(work, "src", "fix.test.ts"), "fixed assertion\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "test: fix");
    git(work, "push", "-q", "origin", "stack-base", "bug/12:refs/pull/7/head");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf8" }).trim();
    const stranger = mkdtempSync(join(root, "review-7."));
    writeFileSync(join(stranger, "commit"), "0".repeat(40));
    writeFileSync(join(stranger, "findings.json"), '{"findings": [{"id": "OTHER"}]}');
    // why: the script tries the newest inputs directory first and ls breaks a time tie by name,
    // so the stranger is made strictly newer instead of left to a race.
    const newer = new Date(Date.now() + 60_000);
    utimesSync(stranger, newer, newer);
    const result = inputs(BUG, [], previous, "stack-base");
    expect(result.read("base")).toBe(`${previous}\n`);
    expect(result.read("merge-base")).toBe(`${previous}\n`);
    expect(result.read("previous")).toBe(`${previous}\n`);
    expect(result.read("commit")).toBe(`${head}\n`);
    expect(result.read("fix.patch")).toContain("+fixed assertion");
    expect(result.read("diff.patch")).toBeNull();
    expect(result.read("findings.json")).toBeNull();
    const first = inputs(BUG, [], undefined, "stack-base");
    expect(first.read("diff.patch")).toContain("fix.test.ts");
    expect(first.read("diff.patch")).not.toContain("a.test.ts");
    expect(first.read("fix.patch")).toBeNull();
  });

  it("gives a later check only the PR's own changes since previous, through a merge of the base and its conflict", () => {
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    };
    const commit = (subject: string) => {
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", subject);
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf8" }).trim();
    };
    git(work, "checkout", "-q", "-b", "moving", "main");
    write("src/shared.ts", "start\n");
    write("src/old.ts", "const oldThing = 1;\n");
    write("docs/old.md", "Calls oldThing.\n");
    write("src/fixed.ts", "const fixedThing = 1;\n");
    write("docs/fixed.md", "Calls fixedThing.\n");
    write("src/base.ts", "const baseThing = 1;\n");
    write("docs/base.md", "Calls baseThing.\n");
    commit("chore: shared");
    git(work, "checkout", "-q", "-b", "later");
    write("src/old.ts", "gone\n");
    write("src/reviewed.ts", "export const reviewedThing = 1;\n");
    write("src/early.test.ts", "assert early\n");
    write("src/shared.ts", "from the pr\n");
    commit("test: red");
    write("src/reviewed.ts", "no declaration now; see reviewedThing\n");
    write("src/early.test.ts", "assert before review\n");
    const previous = commit("feat: reviewed");
    git(work, "checkout", "-q", "moving");
    write("src/from-base.ts", "base code\n");
    write("src/base.ts", "gone\n");
    write("src/shared.ts", "from the base\n");
    commit("feat: base moves");
    git(work, "checkout", "-q", "later");
    expect(() => git(work, "merge", "-q", "moving")).toThrow();
    write("src/shared.ts", "resolved by hand\n");
    commit("chore: merge");
    write("src/fix.ts", "the fix\n");
    write("src/fixed.ts", "gone\n");
    write("src/early.test.ts", "assert after review\n");
    const head = commit("fix: R1");
    git(work, "push", "-q", "-f", "origin", "moving", `${head}:refs/pull/7/head`);

    const retiring = { ...BUG, body: "The bug.\n\n### Retired words\n\n- `declaration`: gone\n" };
    const result = inputs(retiring, [], previous, "moving");
    const whole = inputs(retiring, [], undefined, "moving");
    git(work, "checkout", "-q", "bug/12");
    git(work, "push", "-q", "-f", "origin", "bug/12:refs/pull/7/head");

    const patch = result.read("fix.patch") ?? "";
    expect(patch).toContain("+the fix");
    expect(patch).toContain("+resolved by hand");
    expect(patch).not.toContain("reviewed.ts");
    expect(patch).not.toContain("from-base.ts");
    expect(whole.read("diff.patch")).toContain("reviewed.ts");
    expect(result.read("diff.patch")).toBeNull();
    expect(whole.read("tests-after-red.patch")).toContain("+assert before review");
    expect(result.read("tests-after-red.patch")).not.toContain("+assert before review");
    expect(result.read("tests-after-red.patch")).toContain("+assert after review");
    expect(whole.read("stale-refs.txt")).toContain("src/reviewed.ts");
    expect(whole.read("stale-refs.txt")).toContain("docs/old.md");
    expect(result.read("stale-refs.txt")).not.toContain("src/reviewed.ts");
    expect(result.read("stale-refs.txt")).not.toContain("docs/old.md");
    expect(result.read("stale-refs.txt")).toContain("docs/fixed.md");
    expect(result.read("stale-refs.txt")).not.toContain("docs/base.md");
  });

  it("refuses a previous commit that shares no history with the base, so it cannot be merged with it", () => {
    git(work, "checkout", "-q", "--orphan", "rootless", "bug/12");
    git(work, "commit", "-q", "-m", "chore: no parent");
    const previous = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: work,
      encoding: "utf8",
    }).trim();
    git(work, "checkout", "-q", "-b", "joined", "bug/12");
    git(work, "merge", "-q", "--allow-unrelated-histories", "--no-edit", "rootless");
    git(work, "push", "-q", "-f", "origin", "joined:refs/pull/7/head");
    git(work, "checkout", "-q", "bug/12");
    try {
      expect(() => inputs(BUG, [], previous)).toThrow(/cannot be merged with the base/);
    } finally {
      git(work, "push", "-q", "-f", "origin", "bug/12:refs/pull/7/head");
    }
  });

  it("writes the PR's unanswered bot findings as external-findings.md in every round, and says so when there are none or the read failed", () => {
    const head = execFileSync("git", ["rev-parse", "bug/12"], { cwd: work, encoding: "utf8" });
    const found = [botThread("src/a.ts"), botThread("src/b.ts")];
    const first = inputs(BUG, [], undefined, "main", "bug/12", found).read("external-findings.md");
    const later = inputs(BUG, [], head.trim(), "main", "bug/12", found);

    expect(first).toContain("## E2 src/b.ts:3\n\n- thread: T-src/b.ts\n");
    expect(later.read("fix.patch")).toBe("");
    expect(later.read("external-findings.md")).toBe(first);
    expect(inputs(BUG, []).read("external-findings.md")).toBe(
      "No external review finding on PR #7 of o/r: no unresolved review thread a bot opened is unanswered.\n",
    );
    expect(inputs(BUG, [], undefined, "main", "bug/12", null).read("external-findings.md")).toBe(
      "The external review findings of PR #7 were not read (gh: Bad credentials (HTTP 401)); the review is valid without them.\n",
    );
  });

  it("replays a legacy rules revision without mixing in current instructions or review threads", () => {
    const sha = (ref: string) =>
      execFileSync("git", ["rev-parse", ref], { cwd: work, encoding: "utf8" }).trim();
    const replay = {
      REVIEW_HEAD: sha("bug/12"),
      REVIEW_BASE: sha("main"),
      REVIEW_RULES: sha("main^"),
    };

    const result = inputs(BUG, [], undefined, "main", "bug/12", [botThread("src/a.ts")], replay);

    expect(result.read("commit")).toBe(`${replay.REVIEW_HEAD}\n`);
    expect(result.read("review-protocol.md")).toBe("legacy protocol\n");
    expect(result.read("briefs/review-code.md")).toBe("legacy lens\n");
    expect(result.read("test-commands.md")).toBeNull();
    expect(result.read("external-findings.md")).toBe(
      "The external review findings of PR #7 are not read in a replay.\n",
    );
  });

  it("copies the findings file the check of the previous commit left in its inputs, and no other", () => {
    const revParse = () =>
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf8" }).trim();
    const commit = (name: string) => {
      writeFileSync(join(work, "src", `${name}.ts`), `${name}\n`);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", `fix: ${name}`);
      git(work, "push", "-q", "-f", "origin", "bug/12:refs/pull/7/head");
      return revParse();
    };
    const first = commit("round-one");
    const roundOne = inputs(BUG, []);
    writeFileSync(join(roundOne.out, "findings.json"), '{"findings": [{"id": "R1"}]}');
    const other = mkdtempSync(join(root, "review-7."));
    writeFileSync(join(other, "commit"), "0".repeat(40));
    writeFileSync(join(other, "findings.json"), '{"findings": [{"id": "OTHER"}]}');
    // why: the script tries the newest inputs directory first and ls breaks a time tie by name,
    // so the stranger is made strictly newer than the right one instead of left to a race.
    const newer = new Date(Date.now() + 60_000);
    utimesSync(other, newer, newer);
    const second = commit("round-two");

    const later = inputs(BUG, [], first);

    expect(later.read("commit")).toBe(`${second}\n`);
    expect(later.read("findings.json")).toBe('{"findings": [{"id": "R1"}]}');
  });
});

// why: hw-base moves the driver (B), then an unrelated file while deleting another (C), after the
// commit a report was read at (A); hw-pr, on top of C, changes the driver and adds a recorded fixture.
describe(
  "review-inputs.sh, what a bug fix's review sees beyond the report",
  { timeout: 30_000 },
  () => {
    const sha = (ref: string, short = false) =>
      execFileSync("git", ["rev-parse", ...(short ? ["--short"] : []), ref], {
        cwd: work,
        encoding: "utf8",
      }).trim();
    const head = (ref: string) =>
      git(work, "push", "-q", "-f", "origin", `${ref}:refs/pull/7/head`);
    const commit = (subject: string, files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), text);
      }
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", subject);
    };
    const report = (reproduction: string) => [
      comment(`## Reproduction\n\n${reproduction}\n\n## Simplest fix\n\nChange the driver.`),
    ];
    const TASK = { body: "The task.", labels: [{ name: "task:ready" }], parent_issue_url: null };

    beforeAll(() => {
      git(work, "checkout", "-q", "-b", "hw-base", "main");
      commit("chore: report read here", {
        "src/drivers/driver.ts": "a\n",
        "src/gone.ts": "a\n",
        "src/other.ts": "a\n",
      });
      git(work, "tag", "hw-a");
      commit("feat: driver moves", { "src/drivers/driver.ts": "b\n" });
      git(work, "tag", "hw-b");
      rmSync(join(work, "src/gone.ts"));
      commit("feat: other moves", { "src/other.ts": "c\n" });
      git(work, "tag", "hw-c");
      git(work, "checkout", "-q", "-b", "hw-pr");
      commit("fix: driver", {
        "src/drivers/driver.ts": "fixed\n",
        "src/drivers/recordings/x.json": "{}\n",
      });
      git(work, "push", "-q", "origin", "hw-base");
      git(work, "checkout", "-q", "bug/12");
    });

    afterAll(() => head("bug/12"));

    it.each([
      {
        name: "a device bug with a No hardware test line and a recording in the diff",
        pr: "hw-pr",
        base: "hw-base",
        reproduction: "Seen on: device (emulator)\n\nSeen on: fakes\nCommit 0000000.",
        body: "Fixes the driver.\nNo hardware test: the recording replays it\nNo hardware test, said in passing.",
        expected:
          "Seen on: device (emulator)\nNo hardware test: the recording replays it\n" +
          "Hardware tests in the diff:\n  src/drivers/recordings/x.json\n",
      },
      {
        name: "a report with no Seen on line, a body with no line and a diff with no hardware test",
        pr: "bug/12",
        base: "main",
        reproduction: "Fails.",
        body: null,
        expected:
          "Seen on: not stated\nNo hardware test line: none\nHardware tests in the diff: none\n",
      },
    ])("writes hardware.md for $name", ({ pr, base, reproduction, body, expected }) => {
      head(pr);
      const result = inputs(BUG, report(reproduction), undefined, base, "bug/12", [], {}, {}, body);
      expect(result.read("hardware.md")).toBe(expected);
    });

    it("writes neither hardware.md nor moved-since-triage.txt for a PR with no triage report", () => {
      head("hw-pr");
      const result = inputs(
        TASK,
        [],
        undefined,
        "hw-base",
        "task/12",
        [],
        {},
        {},
        "No hardware test: x",
      );
      expect(result.read("hardware.md")).toBeNull();
      expect(result.read("moved-since-triage.txt")).toBeNull();
    });

    it.each([
      {
        name: "lists each base commit since the report's that touched a file the diff touches, with the file",
        reproduction: () => `Commit ${sha("hw-a", true)}.`,
        expected: () => `${sha("hw-b", true)} feat: driver moves\n  src/drivers/driver.ts\n`,
      },
      {
        name: "also lists a commit that touched a path:line the report names, or deleted the file, and leaves out a path outside the repository",
        reproduction: () =>
          `Seen in src/other.ts:1, src/gone.ts:4 and /opt/elsewhere/tool.ts:2.\nCommit ${sha("hw-a")}`,
        expected: () =>
          `${sha("hw-c", true)} feat: other moves\n  src/gone.ts\n  src/other.ts\n` +
          `${sha("hw-b", true)} feat: driver moves\n  src/drivers/driver.ts\n`,
      },
      {
        name: "says nothing moved when the only later commit touched an unrelated file",
        reproduction: () => `Commit ${sha("hw-b", true)}.`,
        expected: () =>
          "nothing: the files the report and the diff name did not change between the report's commit and the PR's base\n",
      },
      {
        name: "says unknown when the report names no commit",
        reproduction: () => "Fails.",
        expected: () => "unknown: the triage report names no commit\n",
      },
      {
        name: "says unknown when the report's commit is not in the base's history",
        reproduction: () => `Commit ${sha("hw-pr", true)}.`,
        expected: () => `unknown: ${sha("hw-pr", true)} is not in the PR's base history\n`,
      },
      {
        name: "says unknown when the repo does not know the report's commit",
        reproduction: () => "Commit 1234567abc.",
        expected: () => "unknown: 1234567abc is not in the PR's base history\n",
      },
    ])("moved-since-triage.txt $name", ({ reproduction, expected }) => {
      head("hw-pr");
      const result = inputs(BUG, report(reproduction()), undefined, "hw-base");
      expect(result.read("moved-since-triage.txt")).toBe(expected());
    });

    it("writes both files for a later check too, computed for the whole PR", () => {
      head("hw-pr");
      const result = inputs(BUG, report(`Commit ${sha("hw-a")}.`), sha("hw-base"), "hw-base");
      expect(result.read("fix.patch")).toContain("recordings/x.json");
      expect(result.read("moved-since-triage.txt")).toBe(
        `${sha("hw-b", true)} feat: driver moves\n  src/drivers/driver.ts\n`,
      );
      expect(result.read("hardware.md")).toBe(
        "Seen on: not stated\nNo hardware test line: none\n" +
          "Hardware tests in the diff:\n  src/drivers/recordings/x.json\n",
      );
    });
  },
);
