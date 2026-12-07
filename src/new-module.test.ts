import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, ".agents", "scripts", "new-module.mjs");
const MAP = "docs/internal/ARCHITECTURE.md";

const MAP_TEXT = [
  "# Architecture",
  "",
  "## Modules",
  "",
  "| Module | Does | Manual |",
  "|---|---|---|",
  "| leasing | Every lease rule | [leasing](../../src/leasing/AGENTS.md) |",
  "| shared | Small pure helpers | [shared](../../src/shared/AGENTS.md) |",
  "| `ui/` | Web console | [ui](../../ui/AGENTS.md) |",
  "",
  "## Dependencies",
  "",
  "| From | May import |",
  "|---|---|",
  "| leasing | shared |",
  "",
].join("\n");

function checkout(map = MAP_TEXT): string {
  const root = mkdtempSync(join(tmpdir(), "new-module-"));
  mkdirSync(join(root, "docs", "internal"), { recursive: true });
  mkdirSync(join(root, "src", "leasing"), { recursive: true });
  writeFileSync(join(root, MAP), map);
  writeFileSync(join(root, "src", "leasing", "index.ts"), "export {};\n");
  return root;
}

function tree(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [relative(root, file).replaceAll("\\", "/"), readFileSync(file, "utf8")]),
  );
}

function run(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args, "--root", root], {
    encoding: "utf8",
  });
  return { code: result.status, said: `${result.stdout}${result.stderr}`.trim() };
}

describe("new-module.mjs", () => {
  it("creates the index, the manual with its Does line and the one-line CLAUDE.md, and adds the module's row after the last src row of the Modules table", () => {
    const root = checkout();
    const before = tree(root);

    const result = run(root, "host-load", "CPU, memory and disk load samples.");

    expect(result).toEqual({
      code: 0,
      said: "new-module: created src/host-load/ (index.ts, AGENTS.md, CLAUDE.md) and its row in docs/internal/ARCHITECTURE.md",
    });
    expect(tree(root)).toEqual({
      ...before,
      "src/host-load/index.ts": "export {};\n",
      "src/host-load/AGENTS.md": "# Host load\n\nDoes: CPU, memory and disk load samples.\n",
      "src/host-load/CLAUDE.md": "@AGENTS.md\n",
      [MAP]: MAP_TEXT.replace(
        "| `ui/` |",
        "| host-load | CPU, memory and disk load samples | [host-load](../../src/host-load/AGENTS.md) |\n| `ui/` |",
      ),
    });
  });

  it("starts the map's row with a capital and ends the manual's Does line with one full stop", () => {
    const root = checkout();

    run(root, "queue", "the fleet queue");

    const after = tree(root);
    expect(after["src/queue/AGENTS.md"]).toBe("# Queue\n\nDoes: the fleet queue.\n");
    expect(after[MAP]).toContain(
      "| queue | The fleet queue | [queue](../../src/queue/AGENTS.md) |\n",
    );
  });

  it.each([
    { why: "a name in capitals", args: ["HostLoad", "Load samples."], code: 1 },
    { why: "a name with a slash", args: ["core/load", "Load samples."], code: 1 },
    { why: "a name of dots", args: ["..", "Load samples."], code: 1 },
    { why: "a module that exists", args: ["leasing", "Load samples."], code: 1 },
    { why: "a Does line with a table bar", args: ["host-load", "Load | samples."], code: 1 },
    { why: "a Does line of two lines", args: ["host-load", "Load\nsamples."], code: 1 },
    { why: "a Does line of spaces", args: ["host-load", "  "], code: 1 },
    { why: "no Does line", args: ["host-load"], code: 64 },
    { why: "a Does line left unquoted", args: ["host-load", "Load", "samples."], code: 64 },
    {
      why: "a map with no src row in its Modules table",
      args: ["host-load", "Load samples."],
      map: MAP_TEXT.replaceAll("../../src/", "../src/"),
      code: 1,
    },
  ])("refuses $why and changes no file", ({ args, map, code }) => {
    expect(run(checkout(), "host-load", "Load samples.").code).toBe(0);
    const root = checkout(map);
    const before = tree(root);

    const result = run(root, ...args);

    expect(result.code).toBe(code);
    expect(result.said).toMatch(code === 64 ? /^usage: new-module\.mjs / : /^new-module: /);
    expect(tree(root)).toEqual(before);
  });
});
