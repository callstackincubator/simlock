import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { BASH, fakeCommandEnv, writeFakeCommand } from "./test-support/fake-command.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const VERSION = "0.0.0-pack";
const JAIL_FILES: Record<string, number> = {
  "libsimlock-jail.dylib": 0o755,
  "simlock-jail": 0o755,
  "profile.sb": 0o644,
};
const APP_FILES: Record<string, number> = {
  "Info.plist": 0o644,
  "MacOS/simlock-daemon": 0o755,
  "_CodeSignature/CodeResources": 0o644,
};
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { force: true, recursive: true });
  root = undefined;
});

function stepScript(name: string): string {
  const release = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  const step =
    new RegExp(`\\n {6}- name: ${name}\\n[\\s\\S]*?(?=\\n {6}- |\\n\\n)`, "u").exec(release)?.[0] ??
    "";
  const body = /\n {8}run: \|\n((?: {10}.*\n?|\n)*)/.exec(step)?.[1];
  // why: a step whose run is one line has no block to unindent.
  if (body === undefined) return /\n {8}run: (?!\|)(.+)/.exec(step)?.[1] ?? "";
  return body.replace(/^ {10}/gm, "");
}

function write(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

// why: a tar that reads "C:" as a host name cannot open a Windows path, so it runs in the folder.
function listing(tarball: string): string {
  return spawnSync("tar", ["tvzf", basename(tarball)], {
    cwd: dirname(tarball),
    encoding: "utf8",
  }).stdout;
}

// why: the bits that matter are the ones in the tarballs users install, so the claims are checked
// on what the release's own Pack step produces from a built tree with the modes the build sets
// (scripts/build-capture.mjs chmods each capture program 0755).
describe("the Release workflow's Pack step (.github/workflows/release.yml)", () => {
  function project(without?: string): string {
    if (root !== undefined) rmSync(root, { force: true, recursive: true });
    root = mkdtempSync(join(tmpdir(), "simlock-pack-"));
    const dir = join(root, "project");
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const { bin, devEngines, files } = manifest;
    write(
      join(dir, "package.json"),
      JSON.stringify({ bin, devEngines, files, name: "simlock", version: VERSION }, null, 2),
      0o644,
    );
    write(
      join(dir, "dist/cli/main.js"),
      `#!/usr/bin/env node\nconsole.log('${VERSION}');\n`,
      0o755,
    );
    write(join(dir, "dist/bin/simlock-screen-capture"), "binary\n", 0o755);
    write(join(dir, "dist/bin/simlock-device-capture"), "binary\n", 0o755);
    write(join(dir, "dist/bin/simlock-usb-capture"), "binary\n", 0o755);
    write(join(dir, "dist/vendor/scrcpy/NOTICE.md"), "notice\n", 0o644);
    for (const [name, mode] of Object.entries(APP_FILES)) {
      if (name !== without) write(join(dir, "dist/bin/Simlock.app/Contents", name), "app\n", mode);
    }
    for (const [name, mode] of Object.entries(JAIL_FILES)) {
      if (name !== without) write(join(dir, "dist/jail", name), "jail\n", mode);
    }
    const provider = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/e2e/package.json"), "utf8"),
    ) as Record<string, unknown>;
    write(
      join(dir, "packages/e2e/package.json"),
      JSON.stringify(
        {
          files: provider["files"],
          exports: provider["exports"],
          name: "@simlock/e2e",
          type: "module",
          version: VERSION,
        },
        null,
        2,
      ),
      0o644,
    );
    write(join(dir, "packages/e2e/README.md"), "readme\n", 0o644);
    write(
      join(dir, "packages/e2e/dist/index.js"),
      'export const simlockDevices = () => ({name:"simlock", acquire() {}, release() {}});\n',
      0o644,
    );
    write(join(dir, "packages/e2e/dist/index.d.ts"), "export {};\n", 0o644);
    write(join(dir, "packages/e2e/dist/index.test.js"), "export {};\n", 0o644);
    write(join(dir, "packages/e2e/dist/index.test.d.ts"), "export {};\n", 0o644);
    write(join(dir, "packages/e2e/dist/config.sample.js"), "export {};\n", 0o644);

    return dir;
  }

  function runStep(
    script: string,
    dir: string,
    fakes: Record<string, string> = {},
    env: NodeJS.ProcessEnv = {},
  ) {
    // why: Git Bash ships sha256sum but not the shasum the Pack step calls.
    const shims = join(dirname(dir), "shims");
    mkdirSync(shims, { recursive: true });
    if (process.platform === "win32") {
      writeFakeCommand(shims, "shasum", '#!/bin/sh\nshift 2\nexec sha256sum --text "$@"\n');
    }
    for (const [name, source] of Object.entries(fakes)) writeFakeCommand(shims, name, source);
    return spawnSync(BASH, ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        ...fakeCommandEnv(shims),
        RUNNER_TEMP: dirname(dir),
        VERSION,
        ...env,
      },
    });
  }

  function pack(): string {
    const result = runStep(stepScript("Pack"), project());
    expect(result.stderr).not.toContain("::error::");
    expect(result.status, result.stderr).toBe(0);
    return join(root ?? "", "package");
  }

  it("fails the release when dist/jail lacks one of its three files, and when the tarball does", () => {
    const check = stepScript("The simulator jail built");
    const files = Object.keys(JAIL_FILES);
    const outcomes = [undefined, ...files].map((without) => {
      const dir = project(without);
      const checked = runStep(check, dir);
      const packed = runStep(stepScript("Pack"), dir);
      return {
        without,
        checked: checked.status === 0 ? "pass" : checked.stderr + checked.stdout,
        packed: packed.status === 0 ? "pass" : packed.stderr + packed.stdout,
      };
    });
    expect(outcomes[0]).toEqual({ without: undefined, checked: "pass", packed: "pass" });
    for (const outcome of outcomes.slice(1)) {
      expect(outcome.checked).toContain(`::error::dist/jail/${outcome.without} is missing`);
      expect(outcome.packed).toContain(
        `::error::package/dist/jail/${outcome.without} is not in the tarball`,
      );
    }
  });

  it("fails the release when the tarball lacks a file of Simlock.app", () => {
    for (const without of Object.keys(APP_FILES)) {
      const packed = runStep(stepScript("Pack"), project(without));
      expect(packed.status, without).toBe(1);
      expect(packed.stdout + packed.stderr).toContain(
        `::error::package/dist/bin/Simlock.app/Contents/${without} is not in the tarball`,
      );
    }
  });

  // why: these two steps run on the release's Mac only, with `security` and `codesign`, which stand in here.
  it.skipIf(process.platform === "win32")(
    "stops a release that has no signing certificate, and hands the build the certificate of one that has",
    () => {
      const dir = project();
      const step = stepScript("Developer ID certificate");
      const security =
        '#!/bin/sh\n[ "$1" = find-identity ] && echo \'  1) ABC123 "Developer ID Application: Example"\'\nexit 0\n';
      const environment = join(dirname(dir), "github-env");
      const run = (P12: string) =>
        runStep(step, dir, { security }, { P12, P12_PASSWORD: "x", GITHUB_ENV: environment });

      const signed = run("Y2VydGlmaWNhdGU=");
      expect(signed.status, signed.stderr).toBe(0);
      expect(readFileSync(environment, "utf8")).toBe("SIMLOCK_CODESIGN_IDENTITY=ABC123\n");

      const unsigned = run("");
      expect(unsigned.status).toBe(1);
      expect(unsigned.stdout).toContain("::error::APPLE_DEVELOPER_ID_P12 is not set");
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the Developer ID signature of the packed Simlock.app for arm64 and for x86_64, and stops the release when either is not valid",
    () => {
      const dir = project();
      expect(runStep(stepScript("Pack"), dir).status).toBe(0);
      const step = stepScript("Simlock.app in the tarball is signed with a Developer ID");
      // why: refuses what the real one does: a bundle that is not there, a check with no Developer ID requirement, and the CPU the case names.
      const codesign = [
        "#!/bin/sh",
        'for app; do :; done; [ -f "$app/Contents/MacOS/simlock-daemon" ] || exit 1',
        'case "$*" in *\'identifier "dev.simlock.daemon"\'*1.2.840.113635.100.6.1.13*) ;; *) exit 1 ;; esac',
        'case "$*" in *"--arch $UNSIGNED "*) exit 1 ;; esac',
      ].join("\n");
      const run = (UNSIGNED: string) => runStep(step, dir, { codesign }, { UNSIGNED });

      expect(run("none").status).toBe(0);
      for (const arch of ["arm64", "x86_64"]) {
        const refused = run(arch);
        expect(refused.status).toBe(1);
        expect(refused.stdout).toContain(`no valid Developer ID signature for ${arch}`);
      }
    },
  );

  // why: NTFS has no executable bit, so a Windows host cannot make the tarball's modes; the
  // Release workflow packs on a macOS runner.
  it.skipIf(process.platform === "win32")(
    "keeps the iOS capture programs and simlock-daemon executable in the tarball, as it keeps the CLI entry",
    () => {
      const modes = Object.fromEntries(
        listing(join(pack(), `simlock-${VERSION}.tgz`))
          .split("\n")
          .map((line) => line.trim().split(/\s+/))
          .filter((fields) => fields.length > 1)
          .map((fields) => [fields.at(-1), fields[0]]),
      );
      expect({
        cli: modes["package/dist/cli/main.js"],
        daemon: modes["package/dist/bin/Simlock.app/Contents/MacOS/simlock-daemon"],
        deviceCapture: modes["package/dist/bin/simlock-device-capture"],
        screenCapture: modes["package/dist/bin/simlock-screen-capture"],
        usbCapture: modes["package/dist/bin/simlock-usb-capture"],
      }).toEqual({
        cli: "-rwxr-xr-x",
        daemon: "-rwxr-xr-x",
        deviceCapture: "-rwxr-xr-x",
        screenCapture: "-rwxr-xr-x",
        usbCapture: "-rwxr-xr-x",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "a clean offline consumer can install both packed fixtures and detects a substituted archive",
    () => {
      const folder = pack();
      const smoke = () =>
        spawnSync(BASH, [join(REPO_ROOT, "scripts/release-consumer.sh"), folder, VERSION], {
          encoding: "utf8",
          env: { ...process.env, npm_config_offline: "true" },
        });
      const result = smoke();
      expect(result.status, result.stderr).toBe(0);
      writeFileSync(join(folder, `simlock-${VERSION}.tgz`), "changed");
      expect(smoke().status).not.toBe(0);
    },
  );

  it("packs simlock and @simlock/e2e at one version, the second with its built files and no test file, and lists both in SHA256SUMS.txt", () => {
    const folder = pack();
    const files = listing(join(folder, `simlock-e2e-${VERSION}.tgz`))
      .split("\n")
      .map((line) => line.trim().split(/\s+/).at(-1));
    expect(files).toContain("package/dist/index.js");
    expect(files).toContain("package/dist/index.d.ts");
    expect(files.filter((file) => /\.test\.|sample/u.test(file ?? ""))).toEqual([]);
    expect(
      readFileSync(join(folder, "SHA256SUMS.txt"), "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split(/\s+/).at(-1))
        .sort(),
    ).toEqual([`simlock-${VERSION}.tgz`, `simlock-e2e-${VERSION}.tgz`]);
  });
});

// why: the claim is about what the check does to a packed tarball, so each case packs a folder shaped
// like the package's dist/vendor/simslim/ with fake programs (shell scripts that answer as simslim
// does) and runs a copy of the script beside a scratch repo that holds the names Simlock's code does.
describe.skipIf(process.platform === "win32")(
  "the Release workflow's The packed simslim runs step (scripts/check-packed-simslim.mjs)",
  () => {
    const FEATURES = ["push", "storekit"];
    const CATEGORIES = ["widgets", "siri"];
    const PROGRAMS = ["simslim-darwin-arm64", "simslim-darwin-amd64"];
    const LICENCE = "simslim.MIT.txt";

    function program(over: {
      version?: string;
      features?: string[];
      categories?: string[];
    }): string {
      const json = (ids: string[]): string => JSON.stringify(ids.map((id) => ({ id })));
      return [
        "#!/bin/sh",
        'case "$*" in',
        `  version) echo "${over.version ?? "simslim 0.18.0-simlock.1"}" ;;`,
        '  --help) echo "  --no-boot  Configure a shutdown simulator" ;;',
        `  "doctor --list --json") echo '${json(over.features ?? FEATURES)}' ;;`,
        `  "profiles --json") echo '${json(over.categories ?? CATEGORIES)}' ;;`,
        "  *) exit 2 ;;",
        "esac",
      ].join("\n");
    }

    interface Defect {
      mode?: number;
      version?: string;
      features?: string[];
      categories?: string[];
      withoutLicence?: boolean;
    }

    const stepRun = stepScript("The packed simslim runs");

    function check(
      defect: Defect = {},
      broken: string = PROGRAMS[0] ?? "",
      names: { readonly categories?: readonly string[]; readonly version?: string } = {},
    ): { status: number | null; errors: string } {
      root = mkdtempSync(join(tmpdir(), "simlock-check-simslim-"));
      const repo = join(root, "repo");
      write(
        join(repo, "scripts/check-packed-simslim.mjs"),
        readFileSync(join(REPO_ROOT, "scripts/check-packed-simslim.mjs"), "utf8"),
        0o644,
      );
      write(join(repo, "vendor/simslim/LICENSES", LICENCE), "licence\n", 0o644);
      // why: a stand-in for a built file whose source is gone would hide that the script reads a path the build no longer makes.
      const built = (module: string, text: string): void => {
        expect(existsSync(join(REPO_ROOT, `src/${module}.ts`)), module).toBe(true);
        write(join(repo, `dist/${module}.js`), text, 0o644);
      };
      built(
        "contract/slim-features/slim-features",
        `export const SLIM_FEATURE_NAMES = ${JSON.stringify(FEATURES)};\n`,
      );
      built(
        "simslim/answers",
        `export const SIMSLIM_VERSION = "${names.version ?? "0.18.0-simlock.1"}";\n`,
      );
      built(
        "drivers/ios/backends/simctl/definition",
        `const section = { slim: { except: ${JSON.stringify(names.categories ?? CATEGORIES)} } };
         export const simctlDriverConfig = { migrations: [{ migrate: () => ({ section }) }] };\n`,
      );
      const shipped = join(root, "stage/package/dist/vendor/simslim");
      write(join(shipped, "NOTICE.md"), "notice\n", 0o644);
      if (defect.withoutLicence !== true)
        write(join(shipped, "LICENSES", LICENCE), "licence\n", 0o644);
      for (const name of PROGRAMS) {
        const own = name === broken ? defect : {};
        write(join(shipped, name), program(own), own.mode ?? 0o755);
      }
      const packed = join(root, "package");
      mkdirSync(packed);
      spawnSync("tar", [
        "czf",
        join(packed, `simlock-${VERSION}.tgz`),
        "-C",
        join(root, "stage"),
        "package",
      ]);
      // why: the step's own run line is what executes, so deleting or rewording it in release.yml fails here.
      const run = spawnSync(BASH, ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepRun], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, RUNNER_TEMP: root, VERSION },
      });
      return { status: run.status, errors: run.stderr };
    }

    it("fails when Simlock's own side moves alone: a category its migration writes, or the version it works with", () => {
      expect(check({}, "", { categories: [...CATEGORIES, "gone"] })).toEqual({
        status: 1,
        errors: PROGRAMS.map(
          (program) =>
            `::error::${program}: profiles --json lacks [gone] and adds [] against Simlock's names\n`,
        ).join(""),
      });
      expect(check({}, "", { version: "0.19.0" })).toEqual({
        status: 1,
        errors: PROGRAMS.map(
          (program) => `::error::${program} does not run, or does not print "simslim 0.19.0"\n`,
        ).join(""),
      });
    });

    it("passes a package whose both programs run, and fails one that holds a program it cannot run, a licence it lacks or names that differ from Simlock's, whichever program is at fault", () => {
      expect(stepRun).toContain("scripts/check-packed-simslim.mjs");
      expect(check()).toEqual({ status: 0, errors: "" });
      const defects: Record<string, [Defect, (program: string) => string]> = {
        "the program has no execute permission": [
          { mode: 0o644 },
          (program) => `::error::${program} is not executable`,
        ],
        "the version is not the vendored build's": [
          { version: "simslim 0.18.0" },
          (program) =>
            `::error::${program} does not run, or does not print "simslim 0.18.0-simlock.1"`,
        ],
        "a feature differs": [
          { features: ["push", "other"] },
          (program) =>
            `::error::${program}: doctor --list --json lacks [storekit] and adds [other] against Simlock's names`,
        ],
        "a category differs": [
          { categories: ["widgets"] },
          (program) =>
            `::error::${program}: profiles --json lacks [siri] and adds [] against Simlock's names`,
        ],
      };
      const messages: Record<string, string> = {};
      const expected: Record<string, string> = {};
      for (const [name, [defect, message]] of Object.entries(defects)) {
        for (const program of PROGRAMS) {
          const result = check(defect, program);
          messages[`${name}, in ${program}`] =
            result.status === 1 ? result.errors.trim() : `exit ${result.status}`;
          expected[`${name}, in ${program}`] = message(program);
        }
      }
      const noLicence = check({ withoutLicence: true });
      messages["a licence is missing"] =
        noLicence.status === 1 ? noLicence.errors.trim() : `exit ${noLicence.status}`;
      expected["a licence is missing"] = `::error::LICENSES/${LICENCE} is not in the tarball`;
      expect(messages).toEqual(expected);
    });
  },
);

describe("the Release workflow's plan, tag, publish and release steps (.github/workflows/release.yml)", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  const step = (name: string): string =>
    new RegExp(`\\n {6}- name: ${name}\\n[\\s\\S]*?(?=\\n {6}- |\\n\\n)`, "u").exec(
      workflow,
    )?.[0] ?? "";
  // why: the run script of a step with the YAML indent removed, so a block is compared line by line.
  const script = (name: string): string =>
    (/\n {8}run: \|\n((?: {10}.*\n?|\n)*)/.exec(step(name))?.[1] ?? "").replace(/^ {10}/gm, "");
  // why: the match stops at the next job key, so a job without an `if:` reads as empty instead of borrowing the next job's.
  const jobCondition = (jobName: string): string =>
    new RegExp(
      `\\n {4}name: ${jobName}\\n(?:(?! {2}[a-z-]+:\\n)[^\\n]*\\n)*? {4}if: (.*)\\n`,
      "u",
    ).exec(workflow)?.[1] ?? "";
  const block = (...lines: string[]): string => lines.join("\n");
  const inLoop = (text: string): string => text.replace(/^/gmu, "  ");

  it("the workflow text runs the plan's three refusals on the exact conditions, before any tag", () => {
    expect(jobCondition("Plan")).toBe("github.ref == 'refs/heads/main' || inputs.dry_run");
    const plan = script("The tag and the npm versions are free");
    expect(plan).toContain(
      block(
        'if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then',
        '  echo "::error::$TAG exists already"',
        "  exit 1",
        "fi",
      ),
    );
    expect(plan).toContain("for name in simlock @simlock/e2e; do");
    expect(plan).toContain(
      inLoop(
        block(
          'if [ "$status" = 404 ] && [ "$name" = "@simlock/e2e" ]; then',
          '  echo "::error::@simlock/e2e is not on npm yet: create the simlock organisation, publish a 0.0.0 placeholder by hand and add its trusted publisher, then run the release again"',
          "  exit 1",
          "fi",
          'if [ "$status" != 200 ]; then',
          '  echo "::error::npm answered $status for $name"',
          "  exit 1",
          "fi",
        ),
      ),
    );
    expect(plan).toContain(
      inLoop(
        block(
          'published=$(jq -r --arg v "$VERSION" \'.versions[$v].version // empty\' "$RUNNER_TEMP/npm.json")',
          'if [ -n "$published" ]; then',
          '  echo "::error::$name@$VERSION is on npm already"',
          "  exit 1",
          "fi",
        ),
      ),
    );
  });

  it("the workflow text tags, publishes and releases only when the run is not a dry run, and commits both manifests", () => {
    for (const job of ["Tag", "Publish to npm", "GitHub release"]) {
      expect(jobCondition(job)).toBe("${{ !inputs.dry_run }}");
    }
    // why: step() searches the whole workflow, so the hold must be found inside the Plan job's own text.
    const planJob = workflow.slice(
      workflow.indexOf("\n  plan:\n"),
      workflow.indexOf("\n  build:\n"),
    );
    const hold = step("No release without the update check");
    expect(planJob).toContain(hold);
    expect(hold).toContain("        if: ${{ !inputs.dry_run }}\n");
    expect(hold).toContain("        run: node scripts/release.mjs hold");
    expect(script("Release commit and tag")).toContain(
      "git add package.json packages/e2e/package.json CHANGELOG.md",
    );
    const check = script(
      "The tarballs are the planned version, and npm can publish without a token",
    );
    expect(check).toContain('for tarball in "simlock-$VERSION.tgz" "simlock-e2e-$VERSION.tgz"; do');
    expect(check).toContain(
      inLoop(
        block(
          'if [ "$packed" != "$VERSION" ]; then',
          '  echo "::error::the tarball is $name@$packed, not $VERSION"',
          "  exit 1",
          "fi",
        ),
      ),
    );
  });

  it("the workflow text publishes @simlock/e2e before simlock, each skipping only when npm view finds its exact version", () => {
    const publishes = [
      ["Publish @simlock/e2e", "simlock-e2e-$VERSION.tgz", "@simlock/e2e"],
      ["Publish simlock", "simlock-$VERSION.tgz", "simlock"],
    ] as const;
    for (const [stepName, tarball, name] of publishes) {
      expect(script(stepName)).toBe(
        block(
          `if npm view "${name}@$VERSION" version >/dev/null 2>&1; then`,
          `  echo "${name}@$VERSION is on npm already, skipping"`,
          "  exit 0",
          "fi",
          `npm publish "${tarball}" --provenance --access public --tag "$DIST_TAG"`,
        ),
      );
    }
    expect(workflow.indexOf(step("Publish @simlock/e2e"))).toBeLessThan(
      workflow.indexOf(step("Publish simlock")),
    );
  });

  it("the CI gate checks the newest commit whose subject is not a record, whatever its body says", () => {
    const gate = script("CI passed on this commit");
    const line = gate.split("\n").find((candidate) => candidate.startsWith("checked=$(")) ?? "";
    expect(line).not.toBe("");
    root = mkdtempSync(join(tmpdir(), "simlock-gate-"));
    const git = (...args: string[]): string =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: root,
        encoding: "utf8",
      }).stdout.trim();
    git("init", "-q");
    const commit = (message: string): string => {
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    };
    commit("feat: a");
    const withBody = commit("feat: b\n\nchore(release): record 0.12.0 for the fleet window");
    const record = commit("chore(release): record 0.12.0 for the fleet window");
    const checked = (sha: string): string =>
      spawnSync(BASH, ["-c", `${line}\necho "$checked"`], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GITHUB_SHA: sha },
      }).stdout.trim();
    expect(checked(withBody)).toBe(withBody);
    expect(checked(record)).toBe(withBody);
  });

  it("the workflow text attaches both tarballs and the checksums to the release", () => {
    expect(script("Create the release")).toContain(
      '"simlock-$VERSION.tgz" "simlock-e2e-$VERSION.tgz" SHA256SUMS.txt',
    );
  });
});
