import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "adopt-pr.mjs",
);

// why: the fake answers each GET from a file and appends each write to a log, so the test reads
// what the script sent GitHub without a network.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const github = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FILE, "utf8"));
const args = process.argv.slice(2).filter((a) => !["--paginate", "--slurp"].includes(a));
const at = args.find((a) => a.startsWith("repos/"));
if (at.endsWith("/AGENTS_PAUSED")) {
  process.stderr.write("gh: Not Found (HTTP 404)\\n");
  process.exit(1);
}
if (args.includes("POST")) {
  fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ at, sent: JSON.parse(fs.readFileSync(0, "utf8")) }) + "\\n");
  process.stdout.write(JSON.stringify({ number: 31 }));
  process.exit(0);
}
const value = github[at];
if (value === undefined) {
  process.stderr.write("fake gh: unexpected: " + args.join(" ") + "\\n");
  process.exit(9);
}
process.stdout.write(JSON.stringify(process.argv.includes("--slurp") ? [value] : value));
`;

let work: string;
let origin: string;
let commit: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "adopt-"));
  origin = join(root, "origin.git");
  work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "config", "user.name", "Guest");
  git(work, "config", "user.email", "guest@example.com");
  git(work, "config", "commit.gpgsign", "false");
  writeFileSync(join(work, "a.txt"), "base\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "chore: base");
  git(work, "checkout", "-q", "-b", "theirs");
  writeFileSync(join(work, "a.txt"), "theirs\n");
  git(work, "commit", "-q", "-am", "fix: theirs");
  commit = git(work, "rev-parse", "HEAD");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main", "theirs:refs/pull/7/head");
  git(work, "checkout", "-q", "main");
});

const answer = (sha: string) => ({
  body: `## Answer\n\n**A** — Safe: adopt it. → adopt ${sha}\n\n_The maintainer's answer, relayed by an agent._`,
});

function adopt(
  given: string,
  world: { head?: string; state?: string; comments?: object[] },
  ...flags: string[]
) {
  const dir = mkdtempSync(join(tmpdir(), "adopt-gh-"));
  const file = join(dir, "github.json");
  const log = join(dir, "sent.jsonl");
  writeFileSync(log, "");
  writeFileSync(
    file,
    JSON.stringify({
      "repos/o/r/pulls/7": {
        number: 7,
        state: world.state ?? "open",
        title: "fix: theirs",
        user: { login: "guest" },
        head: { sha: world.head ?? commit },
        base: { ref: "main" },
      },
      "repos/o/r/issues/7/comments": world.comments ?? [answer(commit)],
      "repos/o/r/pulls": [],
    }),
  );
  writeFakeCommand(dir, "gh", FAKE_GH);
  const out = spawnSync("node", [SCRIPT, "7", given, ...flags], {
    cwd: work,
    encoding: "utf8",
    env: {
      ...process.env,
      ...fakeCommandEnv(dir),
      FAKE_GH_FILE: file,
      FAKE_GH_LOG: log,
      GH_REPO: "o/r",
    },
  });
  const sent = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { at: string; sent: Record<string, unknown> });
  return { said: `${out.status}: ${out.stdout.trim()}`, sent };
}

describe("adopt-pr.mjs", () => {
  it("adopts only the commit the maintainer's answer names while it is still the open PR's head", () => {
    expect(adopt(commit, {}, "--dry-run").said).toBe(`0: would adopt: #7 ${commit} as adopt/7`);

    const moved = "b".repeat(40);
    expect(adopt(commit, { head: moved }, "--dry-run").said).toBe(
      `1: not adopted: #7 is at ${moved} now, not the commit the maintainer answered about. ` +
        "Screen it again: node .agents/scripts/screen-pr.mjs 7 --ask",
    );
    expect(adopt(commit, { comments: [answer(moved)] }, "--dry-run").said).toBe(
      `1: not adopted: no "## Answer" on #7 says adopt ${commit}. Only the maintainer's answer does.`,
    );
    expect(
      adopt(commit, { comments: [{ body: `I say → adopt ${commit}` }] }, "--dry-run").said,
    ).toContain("1: not adopted: no");
    expect(adopt(commit, { state: "closed" }, "--dry-run").said).toBe(
      "1: not adopted: #7 is closed",
    );
  });

  it("pushes the commit as adopt/<pr> with the author's commit unchanged, opens a draft PR onto the same base, and tells the author where the work continues", () => {
    const { said, sent } = adopt(commit, {});

    expect(said).toBe("0: adopted: #7 as #31 on adopt/7");
    expect(git(origin, "rev-parse", "refs/heads/adopt/7")).toBe(commit);
    expect(sent.map((s) => s.at)).toEqual(["repos/o/r/pulls", "repos/o/r/issues/7/comments"]);
    expect(sent[0]?.sent).toMatchObject({
      title: "fix: theirs",
      head: "adopt/7",
      base: "main",
      draft: true,
    });
    const body = String(sent[0]?.sent["body"]);
    expect(body).toContain(`Adopts #7 by @guest at ${commit}`);
    expect(body).not.toContain("## Request");
    expect(body).not.toContain("fix: theirs");
    expect(String(sent[1]?.sent["body"])).toContain("the work continues in #31");
  });
});
