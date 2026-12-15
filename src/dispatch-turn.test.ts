import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".agents",
  "scripts",
  "dispatch-turn.mjs",
);
const NOW = "2026-12-15T10:30:00.000Z";

function turn(stamp: string): string {
  const out = spawnSync(
    "node",
    [SCRIPT, "--machine", "mac-a", "--now", NOW, "--stamp", stamp, "--dry-run"],
    { encoding: "utf8" },
  );
  return `${out.status}: ${out.stdout.trim()}`;
}

describe("dispatch-turn.mjs", () => {
  it.each([
    ["nobody has dispatched yet", "", "0: go"],
    ["this machine dispatched last", "2026-12-15T10:20:00.000Z mac-a", "0: go"],
    [
      "another machine dispatched 50 minutes ago or more",
      "2026-12-15T09:40:00.000Z mac-b",
      "0: go",
    ],
    ["the stamp is not one it wrote", "paused by hand", "0: go"],
  ])("takes the turn when %s", (_name, stamp, said) => {
    expect(turn(stamp)).toBe(said);
  });

  it("leaves the turn to another machine that dispatched under 50 minutes ago, and says which and when", () => {
    expect(turn("2026-12-15T09:40:00.000Z mac-b")).toBe("0: go");
    expect(turn("2026-12-15T09:41:00.000Z mac-b")).toBe("0: skip: mac-b dispatched 49 min ago");
  });
});
