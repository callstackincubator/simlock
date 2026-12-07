import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
}

function testsAgentsRun(file: string): string {
  const text = read(file);
  const section = /^## Tests agents run\n([\s\S]*?)(?=^## )/m.exec(text)?.[1] ?? "";
  return section
    .split("\n")
    .map((line) =>
      line.startsWith("|") ? line.replace(/ {2,}/g, " ").replace(/-{3,}/g, "-") : line,
    )
    .join("\n")
    .trim();
}

function preloaded(agent: string): string[] {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(read(`.claude/agents/${agent}.md`))?.[1] ?? "";
  const list = /^skills:\n((?: {2}- .+\n?)+)/m.exec(frontmatter)?.[1] ?? "";
  return [...list.matchAll(/^ {2}- (.+)$/gm)].map((item) => item[1] ?? "");
}

describe("the tests agents run", () => {
  it("are copied in the write-tests skill as toolchain.md has them, table padding aside", () => {
    const rules = testsAgentsRun("docs/internal/agent-rules/toolchain.md");

    expect(rules).toContain("`pnpm test:changed`");
    expect(testsAgentsRun(".claude/skills/write-tests/SKILL.md")).toBe(rules);
  });

  it("are the commands the root guide names, and it names no other", () => {
    const rules = testsAgentsRun("docs/internal/agent-rules/toolchain.md");
    const bullet = /^- Run only the tests[\s\S]*?(?=^- |^## )/m.exec(read("AGENTS.md"))?.[0] ?? "";

    const named = [...bullet.replace(/\s+/g, " ").matchAll(/`(pnpm [^`]+)`/g)].map(
      (m) => m[1] ?? "",
    );

    expect(named).toEqual([
      "pnpm exec vitest run --project unit <files>",
      "pnpm typecheck",
      "pnpm test:changed",
    ]);
    expect(
      named.filter((command) => !rules.includes(`\`${command.replace("<files>", "<file>")}\``)),
    ).toEqual([]);
  });

  it.each(["implementer", "bug-triager"])(
    "reach the %s through the write-tests skill its definition loads at start",
    (agent) => {
      expect(preloaded(agent)).toContain("write-tests");
      expect(preloaded("reviewer")).toEqual([]);
    },
  );
});
