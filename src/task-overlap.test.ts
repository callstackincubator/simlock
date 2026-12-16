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
const NONE = { status: 0, lines: ["overlap: none"] };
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

  it.each([
    ["the task depends on the other", { 10: task([LEASE], [20]), 20: task([LEASE]) }],
    ["the other depends on the task", { 10: task([LEASE]), 20: task([LEASE], [10]) }],
    [
      "the task reaches the other through a third task's Depends on",
      { 10: task([LEASE], [15]), 15: task(["src/cli/main.ts"], [20]), 20: task([LEASE]) },
    ],
    ["the other is closed", { 10: task([LEASE]), 20: { ...task([LEASE]), state: "closed" } }],
    ["the other is blocked", { 10: task([LEASE]), 20: task([LEASE], [], ["task:blocked"]) }],
    ["the other is no task", { 10: task([LEASE]), 20: task([LEASE], [], ["bug:ready"]) }],
    [
      "the other names only the directory the file is in",
      { 10: task([LEASE]), 20: task(["src/leasing", "src/leasing/**"]) },
    ],
    [
      "the two share only a file every task adds a line to",
      { 10: task(["src/leasing/index.ts"]), 20: task(["src/leasing/index.ts"]) },
    ],
  ])("prints `overlap: none` and exits 0 when %s", (_name, world) => {
    const alone = { 10: task([LEASE]), 20: task([LEASE]) };
    expect(overlap(["10"], alone)).toEqual({ status: 1, lines: [line(LEASE, 20)] });

    expect(overlap(["10"], world)).toEqual(NONE);
  });

  it.each([
    ["no task number", []],
    ["a word for the number", ["lease"]],
    ["a task the issues do not hold", ["11"]],
  ])("exits 2 on %s", (_name, args) => {
    expect(overlap(args, { 10: task([LEASE]) }).status).toBe(2);
  });
});
