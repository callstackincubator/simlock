import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "escaped-bugs.mjs",
);

// why: the fake answers repo-scoped REST GETs only, as a cloud session's proxy does.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const github = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FILE, "utf8"));
const args = process.argv.slice(2);
if (args[0] !== "api" || args[1] !== "-X" || args[2] !== "GET") process.exit(9);
const fields = {};
for (let i = 4; i < args.length; i += 2) fields[args[i + 1].split("=")[0]] = args[i + 1].split("=")[1];
const value = github[args[3]] ?? [];
const page = Number(fields.page);
process.stdout.write(JSON.stringify(value.slice((page - 1) * 100, page * 100)));
`;

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const MISSING = "0".repeat(40);

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

// why: the origin and the fix are real squash commits, so blame and diff run on real history.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "escaped-bugs-"));
  const work = join(dir, "work");
  mkdirSync(join(work, "src"), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  const commit = (files: Record<string, string>, subject: string) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", subject);
    return git(work, "rev-parse", "HEAD");
  };
  const origin = commit(
    { "src/a.ts": "one\ntwo\nthree\nfour\nfive\n", "src/a.test.ts": "t1\n" },
    "feat: x (#12)",
  );
  const fix = commit(
    { "src/a.ts": "one\ntwo\nTHREE\nfour\nfive\nsix\n", "src/a.test.ts": "t1\nt2\n" },
    "fix: three (#20)",
  );
  return { dir, work, origin, fix };
}

const issue = (number: number, body: string, labels = ["bug:ready"]) => ({
  number,
  title: `bug ${String(number)}`,
  body,
  labels: labels.map((name) => ({ name })),
  state_reason: "completed",
  closed_at: ago(1),
});
const pull = (number: number, closes: number, sha: string, merged = true) => ({
  number,
  body: `Closes #${String(closes)}`,
  head: { ref: `fix/${String(number)}` },
  merge_commit_sha: sha,
  merged_at: merged ? ago(1) : null,
  updated_at: ago(1),
});

function escaped(at: { dir: string; work: string }, github: object, ...args: string[]) {
  writeFileSync(join(at.dir, "github.json"), JSON.stringify(github));
  writeFakeCommand(at.dir, "gh", FAKE_GH);
  const run = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: at.work,
    encoding: "utf8",
    env: {
      ...process.env,
      ...fakeCommandEnv(at.dir),
      FAKE_GH_FILE: join(at.dir, "github.json"),
      GH_REPO: "o/r",
    },
  });
  return { out: run.stdout, err: run.stderr, code: run.status };
}

const blocks = (out: string) =>
  out
    .trim()
    .split("\n\n")
    .map((b) => b.split("\n"));

describe("escaped-bugs.mjs", () => {
  it("prints, for a bug closed by a merged PR, how it was found, where it was seen, the fix, the old lines it changed outside tests and the commit that wrote them", () => {
    const at = repo();
    const since = ago(7).slice(0, 10);

    const { out } = escaped(
      at,
      {
        "repos/o/r/issues": [issue(5, "It breaks.")],
        "repos/o/r/pulls": [pull(20, 5, at.fix)],
        "repos/o/r/issues/5/comments": [
          { body: "## Reproduction\n\nSeen on: device\n\n## Root cause\n\nsrc/a.ts:3" },
        ],
      },
      "--since",
      since,
    );

    expect(blocks(out)).toEqual([
      [
        "#5 bug 5",
        "found by: a person",
        "seen on: device",
        `fix: #20 ${at.fix.slice(0, 9)}`,
        "changed: src/a.ts:3-3, src/a.ts:5-5",
        `origin: ${at.origin.slice(0, 9)} #12 feat: x (2 lines)`,
      ],
      [`escaped-bugs: 1 bugs since ${since}`],
    ]);
  });

  it("leaves out a bug already recorded with ## Escaped, one closed with no merged PR, and an issue that is not a bug", () => {
    const at = repo();

    const { out } = escaped(at, {
      "repos/o/r/issues": [
        issue(5, "x"),
        issue(6, "x"),
        issue(7, "x"),
        issue(8, "x", ["task:ready"]),
      ],
      "repos/o/r/pulls": [pull(20, 5, at.fix), pull(21, 6, at.fix, false), pull(22, 8, at.fix)],
      "repos/o/r/issues/5/comments": [{ body: "## Escaped\n\nOrigin: #12\nClass: fake" }],
    });

    expect(out.trim().split("\n")).toEqual([expect.stringMatching(/^escaped-bugs: 0 bugs since /)]);
  });

  it.each([
    ["Release scenario `03-ios-lease` step 2", "release e2e"],
    ["Scenario: e2e/release/01-install.md step 3", "release e2e"],
    ["Found by the release e2e run.", "release e2e"],
    ["Found while triaging #41.", "triage of #41"],
    ["The nightly slow lane failed.", "slow lane"],
    ["I leased a phone and it broke.", "a person"],
  ])("reads %j as found by %s, and says when the fix commit is not in the clone", (body, by) => {
    const at = repo();

    const { out } = escaped(at, {
      "repos/o/r/issues": [issue(5, `${body}\n\nSeen on: tool output`)],
      "repos/o/r/pulls": [pull(20, 5, MISSING)],
    });

    expect(blocks(out)[0]).toEqual([
      "#5 bug 5",
      `found by: ${by}`,
      "seen on: tool output",
      `fix: #20 ${MISSING.slice(0, 9)}`,
      "changed: unknown (commit not fetched)",
    ]);
  });

  it("--count lists each class and stage with three or more bugs, and counts an unknown class as not classed", () => {
    const at = repo();
    const record = (cls: string, by: string) => [
      {
        body: `## Escaped\n\nOrigin: #12 x\nClass: ${cls}\nMissed by: ${by}\n\n*Written by an agent.*`,
      },
    ];

    const { out } = escaped(
      at,
      {
        "repos/o/r/issues": [1, 2, 3, 4, 5, 6, 7].map((n) => issue(n, "x")),
        "repos/o/r/issues/1/comments": record("fake", "tests"),
        "repos/o/r/issues/2/comments": record("fake", "tests"),
        "repos/o/r/issues/3/comments": record("fake", "tests"),
        "repos/o/r/issues/4/comments": record("race", "review"),
        "repos/o/r/issues/5/comments": record("race", "review"),
        "repos/o/r/issues/6/comments": record("cosmic rays", "review"),
      },
      "--count",
    );

    expect(out.trim().split("\n")).toEqual([
      "class\tmissed by\tbugs\tissues",
      "fake\ttests\t3\t#1 #2 #3",
      "escaped-bugs: 5 bugs classed, 1 not classed, in 4 weeks",
    ]);
  });
});
