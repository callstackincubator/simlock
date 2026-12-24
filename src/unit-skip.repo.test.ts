import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { codeImportSpecifiers } from "./test-support/imports.js";
import { VITEST } from "./test-support/vitest-run.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface SkipGroup {
  readonly files: readonly string[];
  readonly folders: readonly string[];
  readonly keep: readonly string[];
}

const groups = JSON.parse(
  readFileSync(join(REPO_ROOT, "src/test-support/unit-skip.json"), "utf8"),
) as Readonly<Record<string, SkipGroup>>;

const LOADABLE = ["src/test-support/", ".agents/scripts/"];

/**
 * why: what a kit test loads is run code too, and so is what that loads. Every relative import,
 * followed to any depth, must stay in `src/test-support/` or `.agents/scripts/`, and none may
 * name the package itself. Returns each import that leaves them, as `<file> -> <specifier>`.
 */
function productReach(file: string, root: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  return codeImportSpecifiers(readFileSync(join(root, file), "utf8")).flatMap((specifier) => {
    if (/^simlock(\/|$)/.test(specifier)) return [`${file} -> ${specifier}`];
    if (!specifier.startsWith(".")) return [];
    const target = posix.join(posix.dirname(file), specifier);
    if (!LOADABLE.some((folder) => target.startsWith(folder))) return [`${file} -> ${specifier}`];
    const source = target.replace(/\.js$/, ".ts");
    return productReach(existsSync(join(root, source)) ? source : target, root, seen);
  });
}

/** why: what the unit project would run, read from vitest itself, under a value of SIMLOCK_UNIT_SKIP. */
function unitFiles(skip: string | undefined): {
  status: number | null;
  files: string[];
  stderr: string;
} {
  const env = { ...process.env };
  delete env["SIMLOCK_UNIT_SKIP"];
  if (skip !== undefined) env["SIMLOCK_UNIT_SKIP"] = skip;
  const run = spawnSync(
    process.execPath,
    [VITEST, "list", "--project", "unit", "--filesOnly", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  );
  const listed = run.status === 0 ? (JSON.parse(run.stdout) as { file: string }[]) : [];
  return {
    status: run.status,
    files: listed.map(({ file }) => relative(REPO_ROOT, file).replaceAll("\\", "/")),
    stderr: run.stderr,
  };
}

describe("SIMLOCK_UNIT_SKIP (vitest.unit.config.ts)", () => {
  it("unset runs every file of every group; set to kit,ios-driver it leaves out the kit files and the iOS driver's tests but its kept files; a name of no group fails the run", () => {
    const all = unitFiles(undefined);
    const kit = groups["kit"]?.files ?? [];
    const keep = groups["ios-driver"]?.keep ?? [];
    expect(all.status).toBe(0);
    expect(all.files).toEqual(expect.arrayContaining([...kit, ...keep]));
    const ios = all.files.filter((file) => file.startsWith("src/drivers/ios/"));
    expect(ios.length).toBeGreaterThan(keep.length);

    const skipped = unitFiles("kit,ios-driver");
    expect(skipped.status).toBe(0);
    expect(skipped.files.sort()).toEqual(
      all.files
        .filter((file) => !kit.includes(file) && !(ios.includes(file) && !keep.includes(file)))
        .sort(),
    );

    const unknown = unitFiles("kit,nope");
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain('SIMLOCK_UNIT_SKIP names "nope"');
  });
});

describe("the unit test groups CI may leave out (src/test-support/unit-skip.json)", () => {
  it("are kit and ios-driver, and every file, folder and kept file each names exists", () => {
    expect(Object.keys(groups).sort()).toEqual(["ios-driver", "kit"]);
    for (const [name, group] of Object.entries(groups)) {
      for (const path of [...group.files, ...group.folders, ...group.keep]) {
        expect(existsSync(join(REPO_ROOT, path)), `${name}: ${path}`).toBe(true);
      }
      for (const file of [...group.files, ...group.keep]) {
        expect(file, `${name}: a unit test file`).toMatch(/\.test\.tsx?$/);
      }
    }
  });

  // why: ADR 0127 §2 also asks that a file pass in a checkout with the product removed before it
  // joins; that run is too slow for every push, so it is made by hand when the list grows.
  it("kit holds only top-level script tests that load no product code and run no spec-lint", () => {
    const kit = groups["kit"];
    expect(kit?.folders).toEqual([]);
    expect(kit?.keep).toEqual([]);
    expect(kit?.files.length).toBeGreaterThan(0);
    for (const file of kit?.files ?? []) {
      expect(file, "a top-level src/*.test.ts that is no repo-wide check").toMatch(
        /^src\/[\w-]+\.test\.ts$/,
      );
      expect(file).not.toMatch(/\.repo\.test\.ts$/);
      const text = readFileSync(join(REPO_ROOT, file), "utf8");
      // why: spec-lint.mjs reads src/bus/index.ts, so a product change can turn its tests.
      expect(text, `${file} runs spec-lint`).not.toMatch(/spec-lint\.mjs|test-spec-lint/);
      expect(productReach(file, REPO_ROOT), `${file} loads product code`).toEqual([]);
    }
  });

  it("the kit import guard follows helpers and scripts to any depth and names each import that leaves them", () => {
    const root = mkdtempSync(join(tmpdir(), "unit-skip-guard-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const files: Record<string, string> = {
      "src/clean.test.ts":
        'import { a } from "./test-support/helper.js";\nimport "../.agents/scripts/tool.mjs";\nimport "vitest";\n',
      "src/test-support/helper.ts": 'import { b } from "./sibling.js";\n',
      "src/test-support/sibling.ts":
        'import { c } from "node:fs";\nconst fake = `import x from "../ports/x.js"`;\n',
      ".agents/scripts/tool.mjs": 'import { d } from "./shared.mjs";\n',
      ".agents/scripts/shared.mjs": 'import "node:path";\n',
      "src/deep.test.ts": 'import { a } from "./test-support/outer.js";\n',
      "src/test-support/outer.ts": 'import { b } from "./inner.js";\n',
      "src/test-support/inner.ts":
        'import { c } from "../ports/host/index.js";\nimport "simlock/client";\n',
      "src/script.test.ts": 'import "../.agents/scripts/reader.mjs";\n',
      ".agents/scripts/reader.mjs": 'const m = await import("../../src/bus/index.js");\n',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }

    expect(productReach("src/clean.test.ts", root)).toEqual([]);
    expect(productReach("src/deep.test.ts", root)).toEqual([
      "src/test-support/inner.ts -> ../ports/host/index.js",
      "src/test-support/inner.ts -> simlock/client",
    ]);
    expect(productReach("src/script.test.ts", root)).toEqual([
      ".agents/scripts/reader.mjs -> ../../src/bus/index.js",
    ]);
  });

  it("ios-driver leaves out the iOS driver's own tests and keeps those of its config keys and device data table, which every host loads", () => {
    const ios = groups["ios-driver"];
    expect(ios?.files).toEqual([]);
    expect(ios?.folders).toEqual(["src/drivers/ios/"]);
    expect(ios?.keep).toEqual([
      "src/drivers/ios/backends/simctl/definition.test.ts",
      "src/drivers/ios/device-data.test.ts",
    ]);
  });
});
