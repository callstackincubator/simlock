import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "build-capture.mjs");
const SIMSLIM_PROGRAMS = ["simslim-darwin-arm64", "simslim-darwin-amd64"];
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { force: true, recursive: true });
  root = undefined;
});

// why: a copy of the script beside a scratch vendor/ tree, because the script finds the repo from its
// own location and the claim is about what it does with the files it finds there.
function scratchRepo(server: string, digest: string, simslimDigest?: string): string {
  root = mkdtempSync(join(tmpdir(), "simlock-build-capture-"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "vendor", "scrcpy"), { recursive: true });
  mkdirSync(join(root, "vendor", "simslim"), { recursive: true });
  cpSync(SCRIPT, join(root, "scripts", "build-capture.mjs"));
  mkdirSync(join(root, "src", "drivers", "ios", "backends", "simctl", "jail"), { recursive: true });
  writeFileSync(
    join(root, "src", "drivers", "ios", "backends", "simctl", "jail", "profile.sb"),
    "the jail's profile",
  );
  mkdirSync(join(root, "src", "ports", "service", "launcher"), { recursive: true });
  writeFileSync(join(root, "src", "ports", "service", "launcher", "Info.plist"), "the app's plist");
  writeFileSync(join(root, "vendor", "scrcpy", "scrcpy-server-v5.0.1"), server);
  writeFileSync(
    join(root, "vendor", "scrcpy", "SHA256SUMS.txt"),
    `${digest}  scrcpy-server-v5.0.1\n`,
  );
  const programs = SIMSLIM_PROGRAMS.map((name) => `${name} program`);
  SIMSLIM_PROGRAMS.forEach((name, index) => {
    writeFileSync(join(root as string, "vendor", "simslim", name), programs[index] ?? "");
  });
  writeFileSync(
    join(root, "vendor", "simslim", "SHA256SUMS.txt"),
    SIMSLIM_PROGRAMS.map(
      (name, index) => `${simslimDigest ?? sha256(programs[index] ?? "")}  ${name}\n`,
    ).join(""),
  );
  for (const [dir, license] of [
    ["scrcpy", "scrcpy.APACHE-2.0.txt"],
    ["simslim", "simslim.MIT.txt"],
    ["screen-capture", "serve-sim.APACHE-2.0.txt"],
  ] as const) {
    mkdirSync(join(root, "vendor", dir, "LICENSES"), { recursive: true });
    writeFileSync(join(root, "vendor", dir, "NOTICE.md"), `notice of ${dir}`);
    writeFileSync(join(root, "vendor", dir, "LICENSES", license), `license of ${dir}`);
  }
  return root;
}

// why: a `swift` that writes the program where `swift build` would, and names that folder for
// `--show-bin-path`, so the claim about what ships
// beside the iOS programs is checked without a Swift toolchain. It honours `--product` like the
// real build does, and fails the products named in SIMLOCK_FAKE_SWIFT_FAIL so a test can have one
// program build and the other not.
function fakeSwift(repo: string): string {
  const bin = join(repo, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "swift"),
    [
      "#!/bin/sh",
      "product=''",
      'scratch=""',
      'archs=""',
      "count=0",
      "show=0",
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--product" ]; then shift; product="$1"; fi',
      '  if [ "$1" = "--scratch-path" ]; then shift; scratch="$1"; fi',
      '  if [ "$1" = "--arch" ]; then shift; archs="$archs $1"; count=$((count + 1)); fi',
      '  if [ "$1" = "--show-bin-path" ]; then show=1; fi',
      "  shift",
      "done",
      // why: a folder no fixed path in the script would name, as Xcode 27 writes a universal build
      // under out/Products/Release and Xcode 26 under apple/Products/Release; only
      // --show-bin-path knows.
      'out="$scratch/release"',
      'if [ "$count" -gt 1 ]; then out="$scratch/xcode-$count/Products/Release"; fi',
      'if [ "$show" = 1 ]; then echo "$out"; exit 0; fi',
      'case ",$SIMLOCK_FAKE_SWIFT_FAIL," in *",$product,"*) exit 1 ;; esac',
      '/bin/mkdir -p "$out"',
      'echo "program for:$archs" > "$out/$product"',
    ].join("\n"),
  );
  chmodSync(join(bin, "swift"), 0o755);
  // why: marks what it was asked to sign, an app in a file of its own as the real one does, and fails on demand like the fake `swift`.
  writeFileSync(
    join(bin, "codesign"),
    [
      "#!/bin/sh",
      '[ "$SIMLOCK_FAKE_SWIFT_FAIL" = codesign ] && exit 1',
      'for last; do :; done; [ -d "$last" ] && last="$last/signature"',
      'echo "signed: $*" | /usr/bin/sed "s# /.*##" >> "$last"',
    ].join("\n"),
  );
  chmodSync(join(bin, "codesign"), 0o755);
  return bin;
}

// why: an `xcrun` that writes what `swiftc` and `lipo` would, so the claim about the slices is
// checked without Xcode: a slice holds its target and SDK, and `lipo` joins the slices it is given.
// It fails the outputs and the targets named in SIMLOCK_FAKE_XCRUN_FAIL, so a test can lose one
// artifact or one slice.
function fakeXcrun(repo: string): string {
  const bin = join(repo, "fake-xcrun");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "xcrun"),
    [
      "#!/bin/sh",
      'sdk=""; target=""; out=""; tool=""; slices=""',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    --sdk) shift; sdk="$1" ;;',
      '    -target) shift; target="$1" ;;',
      '    -o|-output) shift; out="$1" ;;',
      '    swiftc|lipo) tool="$1" ;;',
      '    */arm64/*|*/x86_64/*) slices="$slices $1" ;;',
      "  esac",
      "  shift",
      "done",
      'name="$(/usr/bin/basename "$out")"',
      'case ",$SIMLOCK_FAKE_XCRUN_FAIL," in *",$name,"*) exit 1 ;; esac',
      'if [ -n "$target" ]; then',
      '  case ",$SIMLOCK_FAKE_XCRUN_FAIL," in *",$target,"*) exit 1 ;; esac',
      "fi",
      'if [ "$tool" = swiftc ]; then echo "$target on $sdk" > "$out"; else /bin/cat $slices > "$out"; fi',
    ].join("\n"),
  );
  chmodSync(join(bin, "xcrun"), 0o755);
  return bin;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("scripts/build-capture.mjs", () => {
  it("fails the build, and copies nothing, when the scrcpy server does not match its pinned SHA-256", () => {
    const repo = scratchRepo("tampered", sha256("the real server"));
    const run = spawnSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
      encoding: "utf8",
      env: { ...process.env, PATH: "" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not match its pinned SHA-256");
    expect(existsSync(join(repo, "dist", "vendor", "scrcpy", "scrcpy-server-v5.0.1"))).toBe(false);
  });

  it("copies a scrcpy server that matches its pin into dist, byte for byte", () => {
    const repo = scratchRepo("the real server", sha256("the real server"));
    execFileSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
      env: { ...process.env, PATH: "" },
      stdio: "pipe",
    });
    expect(
      readFileSync(join(repo, "dist", "vendor", "scrcpy", "scrcpy-server-v5.0.1"), "utf8"),
    ).toBe("the real server");
  });

  it("ships the scrcpy server with its NOTICE.md and every license it needs", () => {
    const repo = scratchRepo("the real server", sha256("the real server"));
    execFileSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
      env: { ...process.env, PATH: "" },
      stdio: "pipe",
    });
    const shipped = join(repo, "dist", "vendor", "scrcpy");
    expect(readFileSync(join(shipped, "NOTICE.md"), "utf8")).toBe("notice of scrcpy");
    expect(readFileSync(join(shipped, "LICENSES", "scrcpy.APACHE-2.0.txt"), "utf8")).toBe(
      "license of scrcpy",
    );
  });

  it("ships both simslim programs executable beside simslim's NOTICE.md and licence, and a program that no longer matches its pin stops the build naming it", () => {
    const repo = scratchRepo("the real server", sha256("the real server"));
    // why: a checkout that lost the execute bit, as an archive or a Windows clone does.
    for (const name of SIMSLIM_PROGRAMS) chmodSync(join(repo, "vendor", "simslim", name), 0o644);
    execFileSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
      env: { ...process.env, PATH: "" },
      stdio: "pipe",
    });
    const shipped = join(repo, "dist", "vendor", "simslim");
    for (const name of SIMSLIM_PROGRAMS) {
      expect(readFileSync(join(shipped, name), "utf8")).toBe(`${name} program`);
      if (process.platform !== "win32")
        expect(statSync(join(shipped, name)).mode & 0o777).toBe(0o755);
    }
    expect(readFileSync(join(shipped, "NOTICE.md"), "utf8")).toBe("notice of simslim");
    expect(readFileSync(join(shipped, "LICENSES", "simslim.MIT.txt"), "utf8")).toBe(
      "license of simslim",
    );

    const changed = scratchRepo("the real server", sha256("the real server"), sha256("other"));
    const run = spawnSync(process.execPath, [join(changed, "scripts", "build-capture.mjs")], {
      encoding: "utf8",
      env: { ...process.env, PATH: "" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("simslim-darwin-arm64 does not match its pinned SHA-256");
  });

  it.skipIf(process.platform !== "darwin")(
    "builds each iOS capture program on its own, the simulator and USB ones universal (arm64 and x86_64) and the device one for the host alone, signs the USB one whole, ships each one that built with serve-sim's NOTICE.md and license, and leaves out what did not build",
    () => {
      const repo = scratchRepo("the real server", sha256("the real server"));
      // why: a developer who signs with a certificate has this set; the first builds here are ad hoc.
      vi.stubEnv("SIMLOCK_CODESIGN_IDENTITY", "");
      const run = (path: string, fail = "") =>
        spawnSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
          encoding: "utf8",
          env: { ...process.env, PATH: path, SIMLOCK_FAKE_SWIFT_FAIL: fail },
        });
      const shipped = join(repo, "dist", "vendor", "screen-capture");
      const simulatorProgram = join(repo, "dist", "bin", "simlock-screen-capture");
      const deviceProgram = join(repo, "dist", "bin", "simlock-device-capture");
      const usbProgram = join(repo, "dist", "bin", "simlock-usb-capture");

      run("");
      expect(existsSync(simulatorProgram)).toBe(false);
      expect(existsSync(deviceProgram)).toBe(false);
      expect(existsSync(shipped)).toBe(false);

      run(fakeSwift(repo));
      expect(readFileSync(simulatorProgram, "utf8")).toBe("program for: arm64 x86_64\n");
      expect(readFileSync(deviceProgram, "utf8")).toBe("program for:\n");
      // why: macOS forgets the Camera permission of a program with an unsigned slice, and the linker
      // signs only arm64, so the finished file is signed whole.
      expect(readFileSync(usbProgram, "utf8")).toBe(
        "program for: arm64 x86_64\nsigned: --force --sign - --identifier dev.simlock.usb-capture\n",
      );
      expect(readFileSync(join(shipped, "NOTICE.md"), "utf8")).toBe("notice of screen-capture");
      expect(readFileSync(join(shipped, "LICENSES", "serve-sim.APACHE-2.0.txt"), "utf8")).toBe(
        "license of screen-capture",
      );

      rmSync(join(repo, "dist"), { force: true, recursive: true });
      vi.stubEnv("SIMLOCK_CODESIGN_IDENTITY", "Developer ID Application: Example");
      run(fakeSwift(repo));
      vi.unstubAllEnvs();
      expect(readFileSync(usbProgram, "utf8")).toContain(
        "signed: --force --sign Developer ID Application: Example --timestamp --identifier dev.simlock.usb-capture",
      );

      rmSync(join(repo, "dist"), { force: true, recursive: true });
      const unsigned = run(fakeSwift(repo), "codesign");
      expect(existsSync(usbProgram)).toBe(false);
      expect(existsSync(deviceProgram)).toBe(true);
      expect(unsigned.stdout + unsigned.stderr).toMatch(/could not sign simlock-usb-capture/u);

      rmSync(join(repo, "dist"), { force: true, recursive: true });
      const deviceFailed = run(fakeSwift(repo), "simlock-device-capture");
      expect(existsSync(simulatorProgram)).toBe(true);
      expect(existsSync(deviceProgram)).toBe(false);
      expect(existsSync(usbProgram)).toBe(true);
      expect(existsSync(join(shipped, "NOTICE.md"))).toBe(true);
      expect(deviceFailed.stdout + deviceFailed.stderr).toMatch(/physical iPhone streams/iu);

      rmSync(join(repo, "dist"), { force: true, recursive: true });
      run(fakeSwift(repo), "simlock-screen-capture");
      expect(existsSync(simulatorProgram)).toBe(false);
      expect(existsSync(deviceProgram)).toBe(true);
      expect(existsSync(join(shipped, "NOTICE.md"))).toBe(true);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "builds the simulator jail's library for the iOS Simulator and its `simlock-jail` program for the Mac, each from an arm64 and an x86_64 slice, ships the profile only beside both, and ships neither a lone slice nor a program that did not build",
    () => {
      const repo = scratchRepo("the real server", sha256("the real server"));
      const run = (path: string, fail = "") =>
        spawnSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
          encoding: "utf8",
          env: { ...process.env, PATH: path, SIMLOCK_FAKE_XCRUN_FAIL: fail },
        });
      const library = join(repo, "dist", "jail", "libsimlock-jail.dylib");
      const compiler = join(repo, "dist", "jail", "simlock-jail");
      const profile = join(repo, "dist", "jail", "profile.sb");

      const noXcrun = run("");
      expect(noXcrun.stdout + noXcrun.stderr).toMatch(/the simulator jail will be unavailable/iu);
      expect(existsSync(library)).toBe(false);
      expect(existsSync(compiler)).toBe(false);
      expect(existsSync(profile)).toBe(false);

      run(fakeXcrun(repo));
      expect(readFileSync(library, "utf8")).toBe(
        "arm64-apple-ios16.0-simulator on iphonesimulator\nx86_64-apple-ios16.0-simulator on iphonesimulator\n",
      );
      expect(readFileSync(compiler, "utf8")).toBe(
        "arm64-apple-macos14.0 on macosx\nx86_64-apple-macos14.0 on macosx\n",
      );
      expect(statSync(compiler).mode & 0o777).toBe(0o755);
      expect(readFileSync(profile, "utf8")).toBe("the jail's profile");

      rmSync(join(repo, "dist"), { force: true, recursive: true });
      const libraryFailed = run(fakeXcrun(repo), "libsimlock-jail.dylib");
      expect(existsSync(library)).toBe(false);
      expect(existsSync(compiler)).toBe(true);
      expect(existsSync(profile)).toBe(false);
      expect(libraryFailed.stdout + libraryFailed.stderr).toMatch(
        /the simulator jail will be unavailable/iu,
      );

      rmSync(join(repo, "dist"), { force: true, recursive: true });
      const intelSliceFailed = run(fakeXcrun(repo), "x86_64-apple-macos14.0");
      expect(existsSync(library)).toBe(true);
      expect(existsSync(compiler)).toBe(false);
      expect(intelSliceFailed.stdout + intelSliceFailed.stderr).toMatch(
        /the simulator jail's profile compiler will be unavailable/iu,
      );
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "builds Simlock.app with simlock-daemon for arm64 and x86_64 in one file and signs the app as dev.simlock.daemon, ad hoc or with the certificate SIMLOCK_CODESIGN_IDENTITY names, and leaves no app behind when a slice or the signature fails",
    () => {
      const repo = scratchRepo("the real server", sha256("the real server"));
      vi.stubEnv("SIMLOCK_CODESIGN_IDENTITY", "");
      const run = (fail: Record<string, string> = {}) =>
        spawnSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${fakeXcrun(repo)}:${fakeSwift(repo)}`, ...fail },
        });
      const app = join(repo, "dist", "bin", "Simlock.app");
      const program = join(app, "Contents", "MacOS", "simlock-daemon");

      run();
      expect(readFileSync(program, "utf8")).toBe(
        "arm64-apple-macos14.0 on macosx\nx86_64-apple-macos14.0 on macosx\n",
      );
      expect(statSync(program).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(app, "Contents", "Info.plist"), "utf8")).toBe("the app's plist");
      expect(readFileSync(join(app, "signature"), "utf8")).toBe(
        "signed: --force --sign - --identifier dev.simlock.daemon\n",
      );

      vi.stubEnv("SIMLOCK_CODESIGN_IDENTITY", "Developer ID Application: Example");
      run();
      vi.unstubAllEnvs();
      expect(readFileSync(join(app, "signature"), "utf8")).toBe(
        "signed: --force --sign Developer ID Application: Example --timestamp --identifier dev.simlock.daemon\n",
      );

      const unsigned = run({ SIMLOCK_FAKE_SWIFT_FAIL: "codesign" });
      expect(existsSync(app)).toBe(false);
      expect(unsigned.stderr).toMatch(/could not sign Simlock.app/u);

      run();
      expect(existsSync(app)).toBe(true);
      const oneSlice = run({ SIMLOCK_FAKE_XCRUN_FAIL: "simlock-daemon" });
      expect(existsSync(app)).toBe(false);
      expect(oneSlice.stderr).toMatch(/could not build simlock-daemon/u);
    },
  );

  it.skipIf(process.platform === "darwin")(
    "builds no simulator jail and no Simlock.app, and says nothing about Xcode when the host is not a Mac",
    () => {
      const repo = scratchRepo("the real server", sha256("the real server"));
      const result = spawnSync(process.execPath, [join(repo, "scripts", "build-capture.mjs")], {
        encoding: "utf8",
        env: { ...process.env, PATH: fakeXcrun(repo) },
      });
      expect(existsSync(join(repo, "dist", "jail"))).toBe(false);
      expect(existsSync(join(repo, "dist", "bin"))).toBe(false);
      expect(result.stdout + result.stderr).not.toMatch(/xcode/iu);
    },
  );
});
