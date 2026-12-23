#!/usr/bin/env node
// `pnpm build:capture`: puts the screen-capture artifacts beside the compiled daemon, which looks for
// them there. The scrcpy server is copied into dist/vendor/scrcpy/ once its SHA-256 matches the pin in
// vendor/scrcpy/SHA256SUMS.txt; a mismatch fails the build. The two simslim programs of
// vendor/simslim/ are checked against their pins the same way and copied to dist/vendor/simslim/
// with the execute permission the package needs. On macOS with a Swift toolchain each
// program of vendor/screen-capture/ is built with its own `swift build --product` and copied to
// dist/bin/ — one failing does not skip the other, and the daemon reports the streams it lost.
// Anywhere else the Swift build is skipped with a note, and the daemon reports iOS streams as
// unavailable. On the same Mac the simulator jail of src/drivers/ios/backends/simctl/jail/ is built too: its
// library for the iOS Simulator and its `simlock-jail` program for the Mac, into dist/jail/ beside
// the profile the program compiles. So is `Simlock.app`, which holds `simlock-daemon`, the program a
// macOS service runs (src/ports/service/launcher/main.swift), into dist/bin/.
// Each artifact ships with its directory's NOTICE.md and LICENSES/ in dist/vendor/<dir>/, because the
// package publishes dist/ and Apache-2.0 §4(a) asks that whoever gets a binary gets its license too.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");

function copyNotices(dir) {
  const target = join(dist, "vendor", dir);
  mkdirSync(target, { recursive: true });
  copyFileSync(join(root, "vendor", dir, "NOTICE.md"), join(target, "NOTICE.md"));
  cpSync(join(root, "vendor", dir, "LICENSES"), join(target, "LICENSES"), { recursive: true });
}

// why: a program or artifact is copied only once its bytes match the digest vendor/<dir>/SHA256SUMS.txt
// pins, and the failure names the file, so a changed byte stops the build where it happened.
function copyPinned(dir, mode) {
  const sums = readFileSync(join(root, "vendor", dir, "SHA256SUMS.txt"), "utf8")
    .trim()
    .split("\n");
  for (const line of sums) {
    const [expected, name] = line.trim().split(/\s+/u);
    const source = join(root, "vendor", dir, name);
    const actual = createHash("sha256").update(readFileSync(source)).digest("hex");
    if (actual !== expected) {
      console.error(`build-capture: ${name} does not match its pinned SHA-256 (${actual})`);
      process.exit(1);
    }
    const target = join(dist, "vendor", dir, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    // why: a checkout may not keep the program's execute bit (an archive, a Windows clone), and a
    // package that holds a program nobody can run is what the release check stops.
    if (mode !== undefined) chmodSync(target, mode);
  }
  copyNotices(dir);
}

// why: with more than one --arch, SwiftPM builds through Xcode's build system, and where that
// writes the binary differs between Xcode versions (26: apple/Products/Release, 27:
// out/Products/Release), so the folder comes from SwiftPM itself rather than a guess. Answers
// undefined when SwiftPM names no folder holding the program.
function builtProductPath(args, product) {
  const binPath = spawnSync("swift", [...args, "--show-bin-path"], { encoding: "utf8" });
  if (binPath.status !== 0) return undefined;
  const built = join(binPath.stdout.trim(), product);
  return existsSync(built) ? built : undefined;
}

// why: one product per call, so a build that fails on one program is not what skips the other;
// the caller decides what the pair of outcomes means.
function buildAndCopySwiftProduct([product, what, archs, identifier], packagePath, scratch) {
  const args = [
    "build",
    "-c",
    "release",
    "--product",
    product,
    "--package-path",
    packagePath,
    "--scratch-path",
    scratch,
    ...archs.flatMap((arch) => ["--arch", arch]),
  ];
  const result = spawnSync("swift", args, { stdio: "inherit" });
  // why: a failed spawn (no `swift` on the PATH) leaves `status` null, which is not 0 either, so
  // this one test covers both the tool that is missing and the build that failed.
  const built = result.status === 0 ? builtProductPath(args, product) : undefined;
  if (built === undefined) {
    console.warn(
      `build-capture: could not build ${product} (is Xcode installed and selected?); ${what} will be unavailable`,
    );
    return false;
  }
  const target = join(dist, "bin", product);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(built, target);
  chmodSync(target, 0o755);
  return identifier === undefined || signWhole(target, identifier);
}

// why: the linker signs the arm64 slice only. macOS records a permission against the whole file's
// signature, so with an unsigned slice the person's answer is forgotten by the next run, and it
// lists a background program under its signer. A program or app that cannot be signed is taken out
// again, since it would ask for ever. Signed ad hoc, macOS knows the program by a hash and asks again
// whenever it changes; SIMLOCK_CODESIGN_IDENTITY names a certificate, and then macOS knows it by that
// and the identifier. The timestamp keeps the signature good after the certificate expires.
function signWhole(target, identifier) {
  const certificate = process.env.SIMLOCK_CODESIGN_IDENTITY;
  const signer = certificate ? ["--sign", certificate, "--timestamp"] : ["--sign", "-"];
  const args = ["--force", ...signer, "--identifier", identifier, target];
  if (spawnSync("codesign", args, { stdio: "inherit" }).status === 0) return true;
  rmSync(target, { recursive: true });
  console.warn(`build-capture: could not sign ${basename(target)}; it will be unavailable`);
  return false;
}

function buildIosCapture() {
  if (process.platform !== "darwin") {
    console.log("build-capture: not macOS, skipping the iOS screen-capture programs");
    return;
  }
  const packagePath = join(root, "vendor/screen-capture");
  const scratch = join(packagePath, ".build/out");
  // why: each program builds on its own -- the device program links a private framework the
  // simulator program never needs, so one failing must not take the other's streams with it. The
  // simulator program runs on the worker's own CPU, and an Intel Mac or an x86_64 macOS VM is a
  // worker too, so it ships universal; the device program needs Xcode 27, which runs on Apple
  // silicon only, so it builds for the host alone. The USB program links public frameworks only and is
  // for the Macs the device program cannot serve, Intel ones among them, so it ships universal.
  const products = [
    ["simlock-screen-capture", "iOS screen streams", ["arm64", "x86_64"]],
    ["simlock-device-capture", "physical iPhone streams through CoreDevice", []],
    [
      "simlock-usb-capture",
      "physical iPhone streams over USB",
      ["arm64", "x86_64"],
      "dev.simlock.usb-capture",
    ],
  ];
  const copied = products.filter((product) =>
    buildAndCopySwiftProduct(product, packagePath, scratch),
  );
  if (copied.length > 0) copyNotices("screen-capture");
}

const JAIL_SOURCES = join(root, "src/drivers/ios/backends/simctl/jail");
const MAC_CPUS = ["arm64", "x86_64"];
const JAIL_MODULE = {
  name: "SimlockJail",
  sources: JAIL_SOURCES,
  flags: ["-import-objc-header", join(JAIL_SOURCES, "private.h")],
};
// why: iOS 16 is the oldest runtime the iOS driver leases, and macOS 14 the oldest Mac the capture
// programs run on.
const JAIL_ARTIFACTS = [
  {
    module: JAIL_MODULE,
    output: join(dist, "jail/libsimlock-jail.dylib"),
    what: "the simulator jail",
    sdk: "iphonesimulator",
    target: "-apple-ios16.0-simulator",
    source: "Jail.swift",
    flags: ["-parse-as-library", "-emit-library"],
  },
  {
    module: JAIL_MODULE,
    output: join(dist, "jail/simlock-jail"),
    what: "the simulator jail's profile compiler",
    sdk: "macosx",
    target: "-apple-macos14.0",
    source: "main.swift",
    flags: ["-lsandbox"],
  },
];

// why: the functions below stay at cyclomatic 4 or less: Fallow counts this spawned script as 0%
// covered, so CRAP is cyclomatic squared plus cyclomatic and its limit of 30 allows 4.
function compileSlice({ output, module, sdk, target, source, flags }, arch) {
  const slice = join(root, "node_modules/.cache", module.name, arch, basename(output));
  mkdirSync(dirname(slice), { recursive: true });
  const args = ["--sdk", sdk, "swiftc", "-O", "-module-name", module.name];
  args.push("-target", `${arch}${target}`, ...module.flags);
  args.push(...flags, join(module.sources, source), "-o", slice);
  return spawnSync("xcrun", args, { stdio: "inherit" }).status === 0 ? slice : undefined;
}

function joinSlices(slices, output) {
  mkdirSync(dirname(output), { recursive: true });
  if (slices.length !== MAC_CPUS.length) return false;
  const lipo = ["lipo", "-create", ...slices, "-output", output];
  return spawnSync("xcrun", lipo, { stdio: "inherit" }).status === 0;
}

// why: SwiftPM builds for the Mac only, and the jail library is loaded inside simulator processes,
// so each artifact here is compiled by `swiftc` against the SDK it runs on, one slice per CPU, and
// `lipo` joins the slices. Both CPUs, because an Intel Mac is a worker too and its simulators
// run x86_64 code.
function buildUniversalSwift(artifact) {
  const slices = MAC_CPUS.map((arch) => compileSlice(artifact, arch)).filter(Boolean);
  if (!joinSlices(slices, artifact.output)) {
    console.warn(
      `build-capture: could not build ${basename(artifact.output)} (is Xcode installed and selected?); ${artifact.what} will be unavailable`,
    );
    return false;
  }
  chmodSync(artifact.output, 0o755);
  return true;
}

function buildSimulatorJail() {
  if (process.platform !== "darwin") {
    console.log("build-capture: not macOS, skipping the simulator jail");
    return;
  }
  const built = JAIL_ARTIFACTS.map((artifact) => buildUniversalSwift(artifact));
  // why: the profile is compiled per simulator on the worker, so it ships as text; it is of no
  // use without both of the others.
  if (built.every(Boolean)) {
    copyFileSync(join(JAIL_SOURCES, "profile.sb"), join(dist, "jail/profile.sb"));
  }
}

const LAUNCHER_SOURCES = join(root, "src/ports/service/launcher");
const LAUNCHER_APP = join(dist, "bin/Simlock.app");
const LAUNCHER = {
  module: { name: "SimlockDaemon", sources: LAUNCHER_SOURCES, flags: [] },
  output: join(LAUNCHER_APP, "Contents/MacOS/simlock-daemon"),
  what: "the program a macOS service runs",
  sdk: "macosx",
  target: "-apple-macos14.0",
  source: "main.swift",
  flags: [],
};

// why: an app and not a bare program, because Login Items names a service after the app it is linked
// to and otherwise after the certificate's holder (ADR 0138). An app that lost its program is taken
// out, so its folder is there only when the launcher is.
function buildServiceLauncher() {
  if (process.platform !== "darwin") {
    console.log("build-capture: not macOS, skipping the service launcher");
    return;
  }
  rmSync(LAUNCHER_APP, { force: true, recursive: true });
  if (!buildUniversalSwift(LAUNCHER)) {
    rmSync(LAUNCHER_APP, { force: true, recursive: true });
    return;
  }
  copyFileSync(join(LAUNCHER_SOURCES, "Info.plist"), join(LAUNCHER_APP, "Contents/Info.plist"));
  signWhole(LAUNCHER_APP, "dev.simlock.daemon");
}

copyPinned("scrcpy");
copyPinned("simslim", 0o755);
buildIosCapture();
buildSimulatorJail();
buildServiceLauncher();
