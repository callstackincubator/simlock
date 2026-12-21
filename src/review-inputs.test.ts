import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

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
});
