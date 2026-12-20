import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error why: a plain script with no types
import { commandFault, toolchainCommands } from "../.agents/scripts/spec-lint-text.mjs";

const TOOLCHAIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "docs",
  "internal",
  "agent-rules",
  "toolchain.md",
);

// why: spec-lint reads the skill's commands alongside toolchain.md, taking the never-run list from
// "## Checks agents never run" to its first `- **` bullet; a reworded section moves them.
describe("the Done when commands spec-lint takes from write-tests and toolchain.md", () => {
  const known = toolchainCommands(
    readFileSync(TOOLCHAIN, "utf8"),
    readFileSync(new URL("../.agents/skills/write-tests/SKILL.md", import.meta.url), "utf8"),
  );

  it.each([
    ["pnpm test:changed", null],
    ["pnpm exec vitest run --project unit src/a.test.ts", null],
    ["pnpm check", null],
    ["pnpm typecheck", null],
    ["pnpm test:console --project=chromium e2e/console/a.spec.ts", null],
    ["pnpm mutate --touched-by HEAD", null],
    ["pnpm check src/stream", "is a check agents never run"],
    ["pnpm mutate src/a.ts", "is a check agents never run"],
    ["pnpm test:console e2e/console/a.spec.ts", "is a check agents never run"],
    ["pnpm test src/stream", "is a check agents never run"],
    ["pnpm lint src/a.ts", "is a check agents never run"],
    ["pnpm test:unit", "is not listed in write-tests or toolchain.md"],
  ])("reads `%s` as %s", (command, fault) => {
    expect(commandFault(command, known)).toBe(fault);
  });
});
