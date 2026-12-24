import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { blankSource } from "./test-support/source-text.js";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
// why: node_modules/.bin holds .cmd shims on Windows, which spawn cannot start; node running each
// tool's entry file starts the same everywhere.
const depcruise = join(
  repoRoot,
  "node_modules",
  "dependency-cruiser",
  "bin",
  "dependency-cruiser.mjs",
);
const scratch = mkdtempSync(join(tmpdir(), "simlock-lint-rules-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface Violation {
  readonly from: string;
  readonly to: string;
  readonly rule: { readonly name: string };
}

function cruise(dir: string, args: readonly string[]): Violation[] {
  const result = spawnSync(process.execPath, [depcruise, ...args, "--output-type", "json"], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout) as { summary: { violations: Violation[] } };
  return parsed.summary.violations;
}

// why: one dependency-cruiser run serves every case, so a fixture named x.ts gets its case's number to keep cases apart; main.ts and testing.ts collect every case's imports.

describe("the repo's known violations", () => {
  const read = (file: string): Violation[] =>
    JSON.parse(readFileSync(join(repoRoot, file), "utf8")) as Violation[];
  const key = (v: Violation): string => `${v.rule.name} ${v.from} -> ${v.to}`;

  it("lists every cycle between components the repo has, and no cycle it no longer has", () => {
    const found = cruise(repoRoot, ["src", "--config", ".dependency-cruiser.cycles.mjs"]);
    expect(found.map(key).sort()).toEqual(
      read(".dependency-cruiser-known-cycles.json").map(key).sort(),
    );
  }, 60_000);

  it("never grows past what the repo had when dependency-cruiser was adopted", () => {
    expect(read(".dependency-cruiser-known-violations.json").length).toBeLessThanOrEqual(24);
    expect(read(".dependency-cruiser-known-cycles.json")).toEqual([]);
  });
});

describe("a backend's folder (ADR 0131 §3)", () => {
  it("names the file when one backend imports another, when code outside imports a file of a backend that is not its index or definition, or when its definition imports its own code, and passes the imports that are allowed", () => {
    const plant = (file: string, text: string): void => {
      mkdirSync(dirname(join(scratch, "backends", file)), { recursive: true });
      writeFileSync(join(scratch, "backends", file), text);
    };
    mkdirSync(join(scratch, "backends"), { recursive: true });
    writeFileSync(
      join(scratch, "backends", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }),
    );
    const android = "src/drivers/android";
    const ios = "src/drivers/ios";
    // why: android's files break the rules, ios's follow them: the same shapes, so a rule that fires on both is no rule.
    plant(`${android}/backends/a/index.ts`, 'import "../b/index.js"; export const a = 1;');
    plant(`${android}/backends/b/index.ts`, "export const b = 1;");
    plant(`${android}/index.ts`, 'import "./backends/a/inner.js"; export const x = 1;');
    plant(`${android}/backends/a/inner.ts`, "export const inner = 1;");
    plant(
      `${android}/backends/a/definition.ts`,
      'import { inner } from "./inner.js"; export const d = inner;',
    );
    plant(`${ios}/backends/a/index.ts`, 'import "./inner.js"; export const a = 1;');
    plant(`${ios}/backends/a/inner.ts`, "export const inner = 1;");
    plant(
      `${ios}/backends/a/definition.ts`,
      'import type { Inner } from "./inner.js"; export type D = Inner;',
    );
    plant(
      `${ios}/index.ts`,
      'import "./backends/a/index.js"; import "./backends/a/definition.js"; export const x = 1;',
    );

    const found = cruise(join(scratch, "backends"), [
      "src",
      "--config",
      join(repoRoot, ".dependency-cruiser.mjs"),
    ])
      .filter((violation) =>
        ["backends-not-each-other", "backend-by-its-index", "definition-is-light"].includes(
          violation.rule.name,
        ),
      )
      .map((violation) => [violation.rule.name, violation.from, violation.to])
      .sort();

    expect(found).toEqual([
      ["backend-by-its-index", `${android}/index.ts`, `${android}/backends/a/inner.ts`],
      [
        "backends-not-each-other",
        `${android}/backends/a/index.ts`,
        `${android}/backends/b/index.ts`,
      ],
      [
        "definition-is-light",
        `${android}/backends/a/definition.ts`,
        `${android}/backends/a/inner.ts`,
      ],
    ]);
  });
});

// why: architecture rule 9's clock half, which no import rule can see: application code reads the
// time and sets timers through the Clock port. The list holds what the repo had when the check
// came in; a fix removes its entry, and nothing joins it.
const KNOWN_TIME_READS: Readonly<Record<string, number>> = { "src/core/usage/index.ts": 1 };
const TIME_READ = /\bDate\.now\(|\bnew Date\(\s*\)|\bset(?:Timeout|Interval)\(/g;

const timeReads = (text: string): number =>
  blankSource(text, { strings: true }).match(TIME_READ)?.length ?? 0;

describe("the time outside src/ports/", () => {
  it("is read, and timers set, only through the Clock port, apart from a known list that only shrinks", () => {
    expect(
      timeReads(
        "// Date.now()\nconst at = Date.now(); new Date(); setTimeout(f, 1); 'setInterval('",
      ),
    ).toBe(3);
    const sources = spawnSync("git", ["ls-files", "src/*.ts", "src/*.tsx"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter((name) => name !== "" && !name.startsWith("src/ports/") && !/test/.test(name));
    const found = Object.fromEntries(
      sources
        .map((name) => [name, timeReads(readFileSync(join(repoRoot, name), "utf8"))] as const)
        .filter(([, count]) => count > 0),
    );

    expect(sources).toEqual(expect.arrayContaining(["src/core/registry.ts", "src/daemon/main.ts"]));
    expect(found).toEqual(KNOWN_TIME_READS);
  });
});

describe("src/shared", () => {
  it("has no index above its seven families, and each family has an index of its own", () => {
    const families = [
      "android-backends",
      "error-message",
      "failure-message",
      "loopback-host",
      "stable-error",
      "tag-only",
      "validation",
    ];
    const directories = readdirSync(join(repoRoot, "src", "shared"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    expect(existsSync(join(repoRoot, "src", "shared", "index.ts"))).toBe(false);
    expect(directories.sort()).toEqual(families);
    expect(
      families.filter((family) => !existsSync(join(repoRoot, "src", "shared", family, "index.ts"))),
    ).toEqual([]);
  });
});

// why: architecture rule 10 for the error-message unwrap, which no import rule can see: src/shared
// holds the one `errorMessage`, so no other source of src/ writes its own copy or its inline form.
const ERROR_MESSAGE_COPY =
  /\binstanceof\s+Error\s*\?\s*[\w$.]+\.message\s*:\s*String\s*\(|\bfunction\s+errorMessage\b/g;

const errorMessageCopies = (text: string): number =>
  blankSource(text, { strings: true }).match(ERROR_MESSAGE_COPY)?.length ?? 0;

describe("the error-message unwrap outside src/shared/", () => {
  it("is written nowhere but in src/shared/, as a copy of errorMessage or inline", () => {
    expect(
      errorMessageCopies(
        [
          "const one = e instanceof Error ? e.message : String(e);",
          "const dotted = r.error instanceof Error ? r.error.message : String(r.error);",
          "const split = e instanceof Error\n  ? e.message\n  : String(e);",
          "const inside = `failed: ${e instanceof Error ? e.message : String(e)}`;",
          ["function", "errorMessage(error: unknown): string { return ''; }"].join(" "),
          "// e instanceof Error ? e.message : String(e)",
          "const quoted = 'e instanceof Error ? e.message : String(e)';",
          "const other = e instanceof Error ? e.stack : String(e);",
        ].join("\n"),
      ),
    ).toBe(5);
    const sources = spawnSync("git", ["ls-files", "src/*.ts", "src/*.tsx"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter(
        (name) => name !== "" && !name.startsWith("src/shared/") && !/\.test\.tsx?$/.test(name),
      );
    const found = Object.fromEntries(
      sources
        .map(
          (name) => [name, errorMessageCopies(readFileSync(join(repoRoot, name), "utf8"))] as const,
        )
        .filter(([, count]) => count > 0),
    );

    expect(sources).toEqual(expect.arrayContaining(["src/cli/errors.ts", "src/mcp/connect.ts"]));
    expect(found).toEqual({});
  });
});
