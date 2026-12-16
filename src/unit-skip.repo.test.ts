import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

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

/** why: a helper a kit test loads is run code too; it may load only Node, vitest and its siblings. */
function helperImportsProduct(helper: string): boolean {
  const text = readFileSync(join(REPO_ROOT, "src/test-support", `${helper}.ts`), "utf8");
  return codeImportSpecifiers(text).some(
    (specifier) => specifier.startsWith(".") && !/^\.\/[\w-]+\.js$/.test(specifier),
  );
}

/**
 * why: only a relative path or the package's own name can reach product code. A relative path
 * may name a script under `.agents/scripts/` or a helper that itself loads no product code.
 */
function productImports(file: string): string[] {
  const text = readFileSync(join(REPO_ROOT, file), "utf8");
  return codeImportSpecifiers(text).filter((specifier) => {
    if (/^simlock(\/|$)/.test(specifier)) return true;
    if (!specifier.startsWith(".")) return false;
    if (/^\.\.\/\.agents\/scripts\/[\w-]+\.mjs$/.test(specifier)) return false;
    const helper = /^\.\/test-support\/([\w-]+)\.js$/.exec(specifier)?.[1];
    return helper === undefined || helperImportsProduct(helper);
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
      expect(productImports(file), `${file} loads product code`).toEqual([]);
    }
  });

  it("ios-driver leaves out the iOS driver's own tests and keeps those of its config keys and device data table, which every host loads", () => {
    const ios = groups["ios-driver"];
    expect(ios?.files).toEqual([]);
    expect(ios?.folders).toEqual(["src/drivers/ios/"]);
    expect(ios?.keep).toEqual([
      "src/drivers/ios/definition.test.ts",
      "src/drivers/ios/device-data.test.ts",
    ]);
  });
});
