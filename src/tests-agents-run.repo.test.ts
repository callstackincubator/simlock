import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function read(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
}

describe("the tests agents run", () => {
  it("are the commands the root guide names, and it names no other", () => {
    const rules =
      read(".agents/skills/write-tests/SKILL.md")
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
});
