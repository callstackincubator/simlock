#!/usr/bin/env node
// `node scripts/check-packed-simslim.mjs <package directory> <version>`: runs the simslim programs
// that the release's simlock tarball holds, extracted into an empty folder, and fails on the first
// thing a user of the package would meet: a program without its execute permission, a program that
// does not run (the Intel one runs under Rosetta on an Apple silicon runner), a licence missing, a
// version or a flag that is not the vendored build's, or a list of names that differs from the
// ones Simlock's own code holds. It reads those lists from the built dist/ beside this script.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(fileURLToPath(import.meta.url), "..", "..");
const PROGRAMS = ["simslim-darwin-arm64", "simslim-darwin-amd64"];
// why: vendor/simslim/NOTICE.md says which build this is; the two move together, so a package that
// holds another build, upstream's own release included, is not the one the notice describes.
const VERSION_LINE = "simslim 0.18.0-simlock.1";

const [packageDir, version] = process.argv.slice(2);
const failures = [];
const fail = (message) => failures.push(message);

function run(program, ...args) {
  const result = spawnSync(program, args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout : undefined;
}

function idsOf(program, args) {
  const out = run(program, ...args);
  if (out === undefined) return undefined;
  return JSON.parse(out).map((entry) => entry.id);
}

function differences(label, program, actual, expected) {
  if (actual === undefined) return fail(`${program}: \`${label}\` did not run`);
  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  if (missing.length + extra.length > 0) {
    fail(`${program}: ${label} lacks [${missing}] and adds [${extra}] against Simlock's names`);
  }
}

function checkProgram(shipped, program, names) {
  const path = join(shipped, program);
  if (!existsSync(path)) return fail(`${program} is not in the tarball`);
  if ((statSync(path).mode & 0o111) !== 0o111) return fail(`${program} is not executable`);
  if (run(path, "version")?.trim() !== VERSION_LINE) {
    return fail(`${program} does not run, or does not print "${VERSION_LINE}"`);
  }
  if (!run(path, "--help")?.includes("--no-boot"))
    fail(`${program}: --help does not list --no-boot`);
  differences(
    "doctor --list --json",
    program,
    idsOf(path, ["doctor", "--list", "--json"]),
    names.features,
  );
  const categories = idsOf(path, ["profiles", "--json"]);
  differences("profiles --json", program, categories, names.categories);
  const gone = names.migrated.filter((name) => categories?.includes(name) === false);
  if (gone.length > 0) {
    fail(`${program} has no category [${gone}], which the ios.slim.categories migration writes`);
  }
}

function checkLicences(shipped) {
  const wanted = [
    "NOTICE.md",
    ...readdirSync(join(root, "vendor/simslim/LICENSES")).map((n) => `LICENSES/${n}`),
  ];
  for (const file of wanted)
    if (!existsSync(join(shipped, file))) fail(`${file} is not in the tarball`);
}

async function simlockNames() {
  const load = (path) => import(pathToFileURL(join(root, "dist", path)).href);
  const { SLIM_FEATURE_NAMES } = await load("contract/slim-features/slim-features.js");
  const { SLIM_CATEGORIES } = await load("drivers/ios/backends/simctl/slim-labels.js");
  const { simctlDriverConfig } = await load("drivers/ios/backends/simctl/definition.js");
  // why: an empty old list left every category on, so the migration answers it with every name it holds. A migration is never removed or reordered, so the rename stays the first.
  const { section } = simctlDriverConfig.migrations[0].migrate({ slim: { categories: [] } });
  return {
    features: [...SLIM_FEATURE_NAMES],
    categories: SLIM_CATEGORIES.map((c) => c.name),
    migrated: section.slim.except,
  };
}

async function main() {
  const folder = mkdtempSync(join(tmpdir(), "simlock-packed-simslim-"));
  try {
    const tarball = join(packageDir, `simlock-${version}.tgz`);
    const untar = spawnSync("tar", ["-xzf", tarball, "-C", folder], { encoding: "utf8" });
    if (untar.status !== 0) return fail(`could not unpack ${tarball}: ${untar.stderr}`);
    const shipped = join(folder, "package/dist/vendor/simslim");
    checkLicences(shipped);
    const names = await simlockNames();
    for (const program of PROGRAMS) checkProgram(shipped, program, names);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

await main();
for (const message of failures) console.error(`::error::${message}`);
process.exit(failures.length === 0 ? 0 : 1);
