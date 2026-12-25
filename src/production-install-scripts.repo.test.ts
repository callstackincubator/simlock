import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly gypfile?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly os?: unknown;
  readonly cpu?: unknown;
  readonly libc?: unknown;
}

/** why: Node's own lookup, but never above `root`: a worktree lies inside the main checkout, whose node_modules may hold another version. */
function installedAt(name: string, from: string, root: string): string | undefined {
  for (let folder = from; ; folder = dirname(folder)) {
    const candidate = join(folder, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (folder === root || folder === dirname(folder)) return undefined;
  }
}

/** why: npm installs a package's required peers too, and leaves out the optional ones. */
function installedWith(manifest: Manifest): string[] {
  const peers = Object.keys(manifest.peerDependencies ?? {}).filter(
    (name) => manifest.peerDependenciesMeta?.[name]?.optional !== true,
  );
  const { dependencies = {}, optionalDependencies = {} } = manifest;
  return [...Object.keys(dependencies), ...Object.keys(optionalDependencies), ...peers];
}

function objectionsTo(folder: string, manifest: Manifest): string[] {
  const { cpu, gypfile, libc, name, os, scripts = {}, version } = manifest;
  const found = INSTALL_SCRIPTS.filter((script) => scripts[script]).map(
    (script) => `the script ${script}`,
  );
  // why: npm runs `node-gyp rebuild` for a binding.gyp unless the package says `gypfile: false`.
  if (gypfile !== false && existsSync(join(folder, "binding.gyp"))) found.push("a binding.gyp");
  // why: such a package is missing on the other platforms, so the test would pass or fail by machine; it fails on all.
  if ([os, cpu, libc].some((limit) => limit !== undefined)) found.push("a platform limit");
  return found.map((what) => `${name}@${version} has ${what}`);
}

/** why: read from the installed manifests, as npm does: the lockfile does not say which package has a script. */
function readProductionTree(given: string): { names: Set<string>; objections: string[] } {
  const root = realpathSync(given);
  const names = new Set<string>();
  const objections: string[] = [];
  const folders = new Set([root]);
  for (const folder of folders) {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Manifest;
    names.add(manifest.name);
    objections.push(...objectionsTo(folder, manifest));
    for (const name of installedWith(manifest)) {
      const found = installedAt(name, folder, root);
      if (found === undefined) objections.push(`${name}, of ${manifest.name}, is not installed`);
      else folders.add(found);
    }
  }
  return { names, objections };
}

/** why: `app` needs `middle`, which needs `deep`: only a walk past the direct dependencies meets `deep`. */
function treeWith(deep: Partial<Manifest>, files: readonly string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), "simlock-install-scripts-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const put = (folder: string, manifest: Partial<Manifest>): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ version: "1.0.0", ...manifest }));
  };
  const middle = join(root, "node_modules", "middle");
  put(root, { name: "app", dependencies: { middle: "1" } });
  put(middle, { name: "middle", dependencies: { deep: "1" } });
  put(join(middle, "node_modules", "deep"), { name: "deep", ...deep });
  for (const file of files) writeFileSync(join(middle, "node_modules", "deep", file), "{}");
  return root;
}

describe("install scripts in the production tree (ADR 0147 §3)", () => {
  it("no package Simlock installs has an install script, nor a binding.gyp that npm would build", () => {
    const { names, objections } = readProductionTree(REPO_ROOT);
    const { dependencies } = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    ) as Required<Manifest>;

    expect([...names]).toEqual(expect.arrayContaining(Object.keys(dependencies)));
    expect(
      objections,
      "an update installs with --ignore-scripts, so what such a package builds or downloads would be missing",
    ).toEqual([]);
  });

  it("names a package below a direct dependency that npm would run something for, or that not every machine can read", () => {
    const clean = { scripts: { build: "tsc", prepare: "tsc" } };
    const cases: [Partial<Manifest>, readonly string[], readonly string[]][] = [
      [clean, [], []],
      [{ scripts: { preinstall: "x" } }, [], ["deep@1.0.0 has the script preinstall"]],
      [{ scripts: { install: "x" } }, [], ["deep@1.0.0 has the script install"]],
      [{ scripts: { postinstall: "x" } }, [], ["deep@1.0.0 has the script postinstall"]],
      [clean, ["binding.gyp"], ["deep@1.0.0 has a binding.gyp"]],
      [{ gypfile: false }, ["binding.gyp"], []],
      [{ os: ["darwin"] }, [], ["deep@1.0.0 has a platform limit"]],
      [{ optionalDependencies: { gone: "1" } }, [], ["gone, of deep, is not installed"]],
      [{ peerDependencies: { gone: "1" } }, [], ["gone, of deep, is not installed"]],
      [
        { peerDependencies: { gone: "1" }, peerDependenciesMeta: { gone: { optional: true } } },
        [],
        [],
      ],
    ];

    for (const [deep, files, objections] of cases) {
      expect(readProductionTree(treeWith(deep, files)).objections).toEqual(objections);
    }
  });
});
