import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, ".agents", "scripts", "edit-hook.mjs");
const RULES = "docs/internal/agent-rules/always-in-scope.md";

function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "edit-hook-repo-"));
  mkdirSync(join(root, dirname(RULES)), { recursive: true });
  writeFileSync(join(root, RULES), "# Always in scope\n\n1. THE RULES\n");
  return root;
}

function note(repo: string, name: string, paths: string, body: string): void {
  mkdirSync(join(repo, ".agents/memory"), { recursive: true });
  writeFileSync(
    join(repo, ".agents/memory", `${name}.md`),
    `---\nname: ${name}\ndescription: About ${name}.\ndate: 2026-12-05\n${paths}---\n\n${body}\n`,
  );
}

function state(): string {
  return mkdtempSync(join(tmpdir(), "edit-hook-"));
}

function edit(
  dir: string,
  cwd: string,
  file: string,
  who: { agent_id?: string; agent_type?: string } = {},
): string {
  const out = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({
      session_id: "s1",
      ...who,
      cwd,
      tool_name: "Edit",
      tool_input: { file_path: file },
    }),
    encoding: "utf8",
    // why: these cases are about what the hook sends, wherever the suite runs: in the main
    // checkout of a clone that worktrees share, the hook would refuse the edit instead.
    env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir, SIMLOCK_MAIN_CHECKOUT: "edit" },
  }).stdout;
  return out === "" ? "" : JSON.parse(out).hookSpecificOutput.additionalContext;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

// why: a worktree can only be cut from a clone that has a commit.
function clone(): string {
  const root = checkout();
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

function attempt(
  cwd: string,
  file: string,
  env: NodeJS.ProcessEnv = {},
  who: { agent_id?: string; agent_type?: string } = {},
): { status: number | null; stderr: string } {
  const dir = state();
  const { SIMLOCK_MAIN_CHECKOUT: _ambient, ...clean } = process.env;
  const out = spawnSync("node", [SCRIPT], {
    input: JSON.stringify({
      session_id: "s1",
      ...who,
      cwd,
      tool_name: "Edit",
      tool_input: { file_path: file },
    }),
    encoding: "utf8",
    env: { ...clean, TMPDIR: dir, TEMP: dir, TMP: dir, ...env },
  });
  return { status: out.status, stderr: out.stderr };
}

function skillsNamed(said: string): string[] {
  return [...said.matchAll(/are the `([\w-]+)` skill/g)].map((match) => match[1] ?? "");
}

describe("edit-hook.mjs", () => {
  it("sends the always-in-scope rules of the edited checkout with an agent's first edit, and not again", () => {
    const dir = state();
    const repo = checkout();

    expect(edit(dir, repo, "src/core/a.ts")).toBe(
      `${RULES}, what any change includes without being asked:\n\n# Always in scope\n\n1. THE RULES\n`,
    );
    expect(edit(dir, repo, join(repo, "src/core/b.ts"))).toBe("");
    expect(edit(dir, repo, "src/core/a.ts", { agent_id: "a1" })).toContain("1. THE RULES");
  });

  it("sends nothing for a file in no checkout, and still sends the rules with the first edit in one", () => {
    const dir = state();
    const repo = checkout();
    const outside = mkdtempSync(join(tmpdir(), "edit-hook-scratch-"));

    expect(edit(dir, repo, join(outside, "notes.test.ts"))).toBe("");
    expect(edit(dir, repo, "README.md")).toContain("1. THE RULES");
  });

  it.each([
    ["src/core/lease.test.ts", ["write-tests"]],
    ["ui/src/screens/pool.dom.test.tsx", ["write-tests"]],
    ["e2e/console/pool.spec.ts", ["write-tests"]],
    ["e2e/slow-ios-boot.test.ts", ["write-tests", "run-slow-lane"]],
    ["src/bus/index.ts", ["add-event"]],
    ["docs/internal/EVENTS.md", ["add-event"]],
    ["website/src/content/docs/docs/reference/events.mdx", ["add-event", "write-user-docs"]],
    ["src/cli/tree.ts", ["change-public-surface"]],
    ["src/http/leases.ts", ["change-public-surface"]],
    ["src/contract/protocol.ts", ["change-public-surface"]],
    ["src/http/leases.test.ts", ["write-tests"]],
    ["ui/src/screens/pool.tsx", ["console-design"]],
    ["ui/src/ds/pill.css", ["console-design"]],
    ["ui/src/ds/tokens.ts", []],
    ["docs/internal/DESIGN.md", ["console-design"]],
    ["website/src/components/Hero.astro", ["brand-visuals"]],
    ["website/og/og.html", ["brand-visuals"]],
    ["website/src/content/docs/docs/guides/leases.mdx", ["write-user-docs"]],
    ["README.md", ["write-user-docs"]],
    ["packages/e2e/README.md", ["write-user-docs"]],
    ["website/README.md", []],
    ["docs/internal/BRAND.md", ["brand-visuals"]],
    ["vendor/scrcpy/NOTICE.md", ["vendor-third-party-code"]],
    ["docs/internal/VENDORED-CODE.md", ["vendor-third-party-code"]],
    ["docs/internal/adr/0001-a.md", ["write-adr"]],
    ["docs/internal/adr/README.md", ["write-adr"]],
    [".agents/memory/a-fact.md", ["remember"]],
    [".claude/skills/add-event/SKILL.md", ["change-agent-kit"]],
    [".agents/skills/review/references/reviewer.md", ["change-agent-kit"]],
    [".claude/settings.json", ["change-agent-kit"]],
    [".agents/skills/review/references/review-code.md", ["change-agent-kit"]],
    [".agents/scripts/claim.mjs", ["change-agent-kit"]],
    ["docs/internal/agent-rules/testing.md", ["change-agent-kit"]],
    [".agents/skills/review/REVIEW.md", ["change-agent-kit"]],
    [".github/labels.json", ["change-agent-kit"]],
    [".github/workflows/ci.yml", []],
    ["src/core/lease.ts", []],
  ])("names for %s the skills %j, with where to read each", (file, skills) => {
    const dir = state();
    const repo = checkout();
    edit(dir, repo, "package.json");

    const said = edit(dir, repo, file);

    expect(skillsNamed(said)).toEqual(skills);
    for (const skill of skills) {
      expect(said).toContain(`${file} is `);
      expect(said).toContain(`or read .agents/skills/${skill}/SKILL.md.`);
    }
  });

  it("names a skill once to an agent, and again to another agent of the session", () => {
    const dir = state();
    const repo = checkout();

    expect(skillsNamed(edit(dir, repo, "src/a.test.ts"))).toEqual(["write-tests"]);
    expect(edit(dir, repo, "src/b.test.ts")).toBe("");
    expect(skillsNamed(edit(dir, repo, "src/bus/index.ts"))).toEqual(["add-event"]);
    expect(skillsNamed(edit(dir, repo, "src/b.test.ts", { agent_id: "a1" }))).toEqual([
      "write-tests",
    ]);
  });

  it("sends a note with the first edit of a file its paths match, once, and never a note that has no paths", () => {
    const dir = state();
    const repo = checkout();
    note(repo, "boot", "paths: src/drivers/**, e2e/slow-*.test.ts, **/NOTICE.md\n", "BOOT FACT");
    note(repo, "listed", "", "LISTED FACT");
    edit(dir, repo, "README.md");

    expect(edit(dir, repo, "src/drivers/README.md")).toBe(
      "Note .agents/memory/boot.md (2026-12-05), which an earlier session left for this path:\n\nBOOT FACT",
    );
    expect(edit(dir, repo, "src/drivers/ios/boot.ts")).toBe("");
    expect(edit(dir, repo, "src/driver-registry/index.ts")).toBe("");
    expect(edit(dir, repo, "e2e/slow-a/b.test.ts", { agent_id: "a0" })).not.toContain("BOOT FACT");
    expect(edit(dir, repo, "NOTICE.md", { agent_id: "a2" })).toContain("BOOT FACT");
    expect(edit(dir, repo, "vendor/x/NOTICE.md", { agent_id: "a3" })).toContain("BOOT FACT");
    expect(edit(dir, repo, "e2e/slow-a.test.ts", { agent_id: "a1" })).toContain("BOOT FACT");
  });

  it("keeps one call under the size the harness shows whole: a note that does not fit comes with the next matching edit", () => {
    const dir = state();
    const repo = checkout();
    note(repo, "a", "paths: docs/**\n", `A ${"x".repeat(5_000)}`);
    note(repo, "b", "paths: docs/*.md\n", `B ${"y".repeat(5_000)}`);

    const first = edit(dir, repo, "docs/one.md");
    const second = edit(dir, repo, "docs/two.md");

    expect(first).toContain("1. THE RULES");
    expect(first).toContain("A xxx");
    expect(first).not.toContain("B yyy");
    expect(first.length).toBeLessThan(10_000);
    expect(second).toMatch(/^Note \.agents\/memory\/b\.md .*\n\nB yyy/);
    expect(edit(dir, repo, "docs/three.md")).toBe("");
  });

  it.each([
    "reviewer",
    "code-reviewer",
    "claims-reviewer",
    "spec-reviewer",
    "spec-checker",
    "spec-explorer",
    "hardware-verifier",
  ])("sends a %s nothing, and any other sub-agent the rules and the skill", (agent) => {
    const dir = state();
    const repo = checkout();

    expect(edit(dir, repo, "src/a.test.ts", { agent_id: "a1", agent_type: agent })).toBe("");
    const said = edit(dir, repo, "src/a.test.ts", {
      agent_id: "a2",
      agent_type: "general-purpose",
    });
    expect(said).toContain("1. THE RULES");
    expect(skillsNamed(said)).toEqual(["write-tests"]);
  });

  it.each(["implementer", "bug-triager"])(
    "sends a %s the shared scope once alongside its path skill",
    (agent) => {
      const dir = state();
      const repo = checkout();
      const who = { agent_id: "a1", agent_type: agent };

      const said = edit(dir, repo, "src/a.test.ts", who);

      expect(skillsNamed(said)).toEqual(["write-tests"]);
      expect(said).toContain("THE RULES");
      expect(edit(dir, repo, "package.json", who)).toBe("");
    },
  );

  it("refuses an edit of a tracked file in the main checkout once a worktree shares the clone, for every agent, and nowhere else", () => {
    const repo = clone();
    const tracked = join(repo, RULES);
    expect(attempt(repo, tracked).status).toBe(0);

    const tree = join(mkdtempSync(join(tmpdir(), "edit-hook-tree-")), "task-1");
    git(repo, "worktree", "add", "-q", "-b", "task/1", tree);

    const refused = attempt(repo, tracked);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain(".agents/scripts/worktree.sh");
    expect(attempt(tree, RULES, {}, { agent_id: "a1", agent_type: "reviewer" }).status).toBe(0);
    expect(attempt(repo, RULES, {}, { agent_id: "a1", agent_type: "reviewer" }).status).toBe(2);
    expect(attempt(tree, join(tree, RULES)).status).toBe(0);
    expect(attempt(repo, join(repo, "notes", "new.md")).status).toBe(0);
    expect(attempt(repo, tracked, { SIMLOCK_MAIN_CHECKOUT: "edit" }).status).toBe(0);
  });

  it("names only skills this repository has", () => {
    const dir = state();
    const paths = [
      "e2e/slow-ios-boot.test.ts",
      "src/bus/index.ts",
      "src/cli/tree.ts",
      "docs/internal/EVENTS.md",
      "ui/src/screens/pool.tsx",
      "website/og/og.html",
      "website/src/content/docs/docs/introduction/index.mdx",
      "vendor/README.md",
      "docs/internal/adr/README.md",
      ".agents/memory/a-fact.md",
      ".claude/settings.json",
    ];

    const named = paths.flatMap((file) => skillsNamed(edit(dir, REPO_ROOT, file)));

    expect(named).toEqual([
      "write-tests",
      "run-slow-lane",
      "add-event",
      "change-public-surface",
      "console-design",
      "brand-visuals",
      "write-user-docs",
      "vendor-third-party-code",
      "write-adr",
      "remember",
      "change-agent-kit",
    ]);
    expect(
      named.filter((skill) => !existsSync(join(REPO_ROOT, ".agents/skills", skill, "SKILL.md"))),
    ).toEqual([]);
  });
});
