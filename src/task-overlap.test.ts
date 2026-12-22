import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "task-overlap.mjs");

function task(files: string[], depends: number[] = [], labels = ["task:ready"]) {
  const body = `Part of #1.\n\n## Technical spec\n\n### Modules touched\n\nSearches: \`x\` (1 hit).\n\n${files
    .map((f) => `- \`${f}\`: changed.`)
    .join("\n")}\n\n### Tests\n\n## Depends on\n\n${depends.map((d) => `- #${d}`).join("\n")}\n`;
  return { body, labels };
}

function overlap(args: string[], world?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "task-overlap-"));
  const file = join(dir, "world.json");
  writeFileSync(file, JSON.stringify(world ?? {}));
  try {
    const stdout = execFileSync(
      process.execPath,
      [SCRIPT, ...args, ...(world ? ["--world", file] : [])],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { status: 0, lines: stdout.split("\n").filter(Boolean) };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, lines: failed.stdout.split("\n").filter(Boolean) };
  }
}

const LEASE = "src/leasing/lease.ts";
const line = (file: string, other: number) =>
  `B #10 Modules touched: ${file} is also in #${other}, and neither is under the other's Depends on`;

describe("task-overlap.mjs", () => {
  it("prints one line per file another open draft or ready task also touches, of any feature, and exits 1", () => {
    const result = overlap(["10"], {
      10: task([LEASE, "src/core/registry.ts", "src/http/app.ts"]),
      20: { ...task([LEASE, "core/registry.ts"], [], ["task:draft"]), parent: 2 },
      30: task(["src/cli/main.ts"]),
    });

    expect(result).toEqual({
      status: 1,
      lines: [line(LEASE, 20), line("src/core/registry.ts", 20)],
    });
  });
});
