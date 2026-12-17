import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
}

function preloaded(agent: string): string[] {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(read(`.claude/agents/${agent}.md`))?.[1] ?? "";
  const list = /^skills:\n((?: {2}- .+\n?)+)/m.exec(frontmatter)?.[1] ?? "";
  return [...list.matchAll(/^ {2}- (.+)$/gm)].map((item) => item[1] ?? "");
}

describe("the tests agents run", () => {
  it("are the commands the root guide names, and it names no other", () => {
    const rules =
      read(".claude/skills/write-tests/SKILL.md")
        .split("## Tests agents run")[1]
        ?.split("\n## ")[0] ?? "";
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
