import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { jailScripts } from "./jail-xcrun.js";

const udid = "11111111-2222-3333-4444-555555555555";
const set = "/devices/ios";
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { force: true, recursive: true });
  root = undefined;
});

// why: a `xcrun` and an `xcodebuild` that record each call and whether the jail's two keys came with it, and answer `simctl boot` and `list devices` as the case says, so the scripts are judged by what they run, not by their text.
function scratch(): string {
  root = mkdtempSync(join(tmpdir(), "simlock-jail-xcrun-"));
  const fake = (name: string, body: string) => {
    writeFileSync(join(root as string, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root as string, name), 0o755);
  };
  fake(
    "real-xcrun",
    [
      'keys=n; [ -n "$SIMCTL_CHILD_DYLD_INSERT_LIBRARIES" ] && [ -n "$SIMCTL_CHILD_SIMLOCK_JAIL_DIR" ] && keys=y',
      'echo "$keys $*" >> "$FAKE_LOG"',
      'case "$*" in',
      '  *" list devices"*) echo "    iPhone ($FAKE_UDID) ($FAKE_STATE)";;',
      '  *" boot "*) [ -n "$FAKE_BOOT_ERR" ] && echo "$FAKE_BOOT_ERR" >&2; exit "${FAKE_BOOT_CODE:-0}";;',
      "esac",
    ].join("\n"),
  );
  fake(
    "real-xcodebuild",
    [
      'echo "xcodebuild $*" >> "$FAKE_LOG"',
      'echo "$SIMCTL_CHILD_SIMLOCK_JAIL_DIR" > "$FAKE_LOG.keys"',
    ].join("\n"),
  );
  const scripts = jailScripts({
    jailRoot: "/home/.simlock/jail",
    library: "/pkg/dist/jail/libsimlock-jail.dylib",
    realXcodebuild: join(root, "real-xcodebuild"),
    realXcrun: join(root, "real-xcrun"),
  });
  mkdirSyncBin(root);
  fake("bin/xcrun", scripts.xcrun);
  fake("bin/xcodebuild", scripts.xcodebuild);
  return root;
}

function mkdirSyncBin(base: string): void {
  spawnSync("mkdir", ["-p", join(base, "bin")]);
}

function run(
  script: "xcrun" | "xcodebuild",
  args: readonly string[],
  env: Record<string, string> = {},
): {
  code: number | null;
  stderr: string;
  log: string[];
  keysSeenByXcodebuild: string | undefined;
} {
  const base = scratch();
  const log = join(base, "log");
  writeFileSync(log, "");
  const keysFile = `${log}.keys`;
  const result = spawnSync(join(base, "bin", script), args, {
    encoding: "utf8",
    env: { FAKE_LOG: log, FAKE_STATE: "Shutdown", FAKE_UDID: udid, PATH: "/usr/bin:/bin", ...env },
  });
  return {
    code: result.status,
    log: readFileSync(log, "utf8").split("\n").filter(Boolean),
    stderr: result.stderr,
    keysSeenByXcodebuild: existsSync(keysFile) ? readFileSync(keysFile, "utf8").trim() : undefined,
  };
}

const alreadyBooted = {
  FAKE_BOOT_CODE: "164",
  FAKE_BOOT_ERR: "Unable to boot device in current state: Booted",
};
const failedBoot = { FAKE_BOOT_CODE: "3", FAKE_BOOT_ERR: "boot broke" };
const xcodebuildArgs = [
  "test-without-building",
  "-destination",
  `platform=iOS Simulator,id=${udid}`,
  `-DVTSimulatorSetLocation=${set}`,
];

// why: the scripts are shell programs the driver only writes to a folder, so they are judged by running the generated text (pure logic with many cases), not through the driver.
// why: the scripts run under `/bin/sh` and the sandbox is macOS-only, so a Windows runner has no shell to run them in.
describe.skipIf(process.platform === "win32")(
  "a sandboxed worker's xcrun and xcodebuild scripts (ADR 0103, I17)",
  () => {
    it.each([
      ["simctl boot", "xcrun", ["simctl", "boot", udid], {}, 0, [`y simctl boot ${udid}`]],
      [
        "simctl --set boot",
        "xcrun",
        ["simctl", "--set", set, "boot", udid],
        {},
        0,
        [`y simctl --set ${set} boot ${udid}`],
      ],
      [
        "bootstatus -b becomes boot, then bootstatus without -b",
        "xcrun",
        ["simctl", "bootstatus", udid, "-b"],
        {},
        0,
        [`y simctl boot ${udid}`, `y simctl bootstatus ${udid}`],
      ],
      [
        "bootstatus -b with --set keeps the set on both",
        "xcrun",
        ["simctl", "--set", set, "bootstatus", udid, "-b"],
        {},
        0,
        [`y simctl --set ${set} boot ${udid}`, `y simctl --set ${set} bootstatus ${udid}`],
      ],
      [
        "boot says already booted: goes on to bootstatus",
        "xcrun",
        ["simctl", "bootstatus", udid, "-b"],
        alreadyBooted,
        0,
        [`y simctl boot ${udid}`, `y simctl bootstatus ${udid}`],
      ],
      [
        "boot fails otherwise: its exit code, no bootstatus",
        "xcrun",
        ["simctl", "bootstatus", udid, "-b"],
        failedBoot,
        3,
        [`y simctl boot ${udid}`],
      ],
      [
        "simctl launch and list: the keys, the arguments unchanged",
        "xcrun",
        ["simctl", "launch", udid, "com.app"],
        {},
        0,
        [`y simctl launch ${udid} com.app`],
      ],
      ["simctl list", "xcrun", ["simctl", "list"], {}, 0, ["y simctl list"]],
      [
        "xcodebuild on a shut-down simulator boots it with the keys first",
        "xcodebuild",
        xcodebuildArgs,
        {},
        0,
        [
          `y simctl --set ${set} list devices`,
          `y simctl --set ${set} boot ${udid}`,
          `xcodebuild ${xcodebuildArgs.join(" ")}`,
        ],
      ],
      [
        "xcodebuild whose boot fails: the boot's code, the real xcodebuild not run",
        "xcodebuild",
        xcodebuildArgs,
        failedBoot,
        3,
        [`y simctl --set ${set} list devices`, `y simctl --set ${set} boot ${udid}`],
      ],
      [
        "xcodebuild on a booted simulator: no boot",
        "xcodebuild",
        xcodebuildArgs,
        { FAKE_STATE: "Booted" },
        0,
        [`y simctl --set ${set} list devices`, `xcodebuild ${xcodebuildArgs.join(" ")}`],
      ],
      [
        "xcrun xcodebuild: the same as xcodebuild",
        "xcrun",
        ["xcodebuild", ...xcodebuildArgs],
        {},
        0,
        [
          `y simctl --set ${set} list devices`,
          `y simctl --set ${set} boot ${udid}`,
          `xcodebuild ${xcodebuildArgs.join(" ")}`,
        ],
      ],
      [
        "xcodebuild with no simulator destination: unchanged",
        "xcodebuild",
        ["-version"],
        {},
        0,
        ["xcodebuild -version"],
      ],
      [
        "any other xcrun call: unchanged, no keys",
        "xcrun",
        ["--find", "clang"],
        {},
        0,
        ["n --find clang"],
      ],
    ] as const)("%s", (_case, script, args, env, code, log) => {
      const outcome = run(script, args, env);

      expect(outcome.code).toBe(code);
      expect(outcome.log).toEqual(log);
      if (code !== 0) expect(outcome.stderr).toContain("boot broke");
      // why: the real xcodebuild starts the test runner in the simulator and must not carry the jail's keys there.
      expect(outcome.keysSeenByXcodebuild).toBe(
        log.some((line) => line.startsWith("xcodebuild")) ? "" : undefined,
      );
    });
  },
);
