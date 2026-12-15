import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import type { AndroidSdkPaths } from "../src/drivers/android/testing.js";
import { defaultWorkerLockPath } from "../src/ports/host/index.js";
import { ANDROID_SDK, requireAndroidSdk, runSdkTool } from "./helpers/test-android-sdk.js";
import { type TestEnv, withDaemon } from "./helpers/index.js";
import { DEVICE_READY_MS, waitFor } from "./helpers/wait.js";

const execFileAsync = promisify(execFile);

/** why: Simlock's emulators live on Simlock's own adb server, so that is the one to ask. */
async function adbDevices(sdk: AndroidSdkPaths, serverPort: number): Promise<string[]> {
  const { stdout } = await runSdkTool(sdk.adb, ["-P", String(serverPort), "devices"]).catch(() => ({
    stdout: "",
  }));
  return stdout
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.endsWith("device"))
    .map((line) => line.split(/\s+/)[0] as string);
}

/**
 * why: the daemon's "fell back to a cold boot" warning is raised unless the emulator's log holds this line, so the same line is the evidence here that the snapshot loaded, however long the boot took.
 */
async function bootedFromSnapshot(deviceRoot: string, driverDeviceId: string): Promise<boolean> {
  const log = await readFile(
    join(deviceRoot, driverDeviceId, "simlock.avd", "emulator.log"),
    "utf8",
  );
  return log.includes("Successfully loaded snapshot 'simlock_boot'");
}

// why: the emulator rewrites `config.ini` with spaces around `=` (`simlock.gpu = auto`), and Simlock reads either form (`avd-config.ts` `iniValues`).
const autoRecord = /^simlock\.gpu\s*=\s*auto\s*$/m;

/** why: I3 names these as software renderers; the check reads the emulator's own log, never the mode line, which says `host` under `-gpu host` also when the emulator draws in software. */
const SOFTWARE_ADAPTERS = [
  "swiftshader",
  "llvmpipe",
  "lavapipe",
  "softpipe",
  "microsoft basic render",
  "software renderer",
];

/** why: I3: the first whole `Graphics Adapter <name>` line of an emulator log (the `Vendor` line before it is skipped); `undefined` when there is none. */
function adapterNamed(log: string): string | undefined {
  return /^.*?Graphics Adapter(?:[ \t]+(?!Vendor\b)(.*?))?[ \t]*\r?\n/m.exec(log)?.[1]?.trim();
}

/** why: B14: a copy draws on the host GPU when its log names an adapter that is a name and no software renderer (I3), whatever its mode line says. */
function expectHostAdapter(log: string): void {
  const adapter = adapterNamed(log);
  expect(adapter, "the copy's log names a graphics adapter").toBeDefined();
  expect(adapter, "a copy draws on the host GPU, not a software renderer").not.toBe("");
  for (const software of [...SOFTWARE_ADAPTERS, "n/a"]) {
    expect((adapter ?? "").toLowerCase()).not.toContain(software);
  }
}

/** why: B7 on a real emulator needs the emulator to draw in software while the worker asks for `-gpu host`, as it does on a host with no usable GPU. This is that host, imitated: an SDK folder of links to the real one, whose `emulator` launcher runs the real launcher with `-gpu host` replaced by `swiftshader_indirect`. Nothing in the real SDK folder changes. */
async function softwareDrawingSdk(realRoot: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "simlock-software-sdk-"));
  for (const entry of await readdir(realRoot)) {
    if (entry !== "emulator") await symlink(join(realRoot, entry), join(root, entry));
  }
  await mkdir(join(root, "emulator"));
  for (const entry of await readdir(join(realRoot, "emulator"))) {
    if (entry !== "emulator") {
      await symlink(join(realRoot, "emulator", entry), join(root, "emulator", entry));
    }
  }
  const launcher = join(root, "emulator", "emulator");
  await writeFile(
    launcher,
    `#!/bin/sh
previous=
for argument in "$@"; do
  shift
  if [ "$previous:$argument" = "-gpu:host" ]; then set -- "$@" swiftshader_indirect; else set -- "$@" "$argument"; fi
  previous="$argument"
done
exec '${join(realRoot, "emulator", "emulator")}' "$@"
`,
  );
  await chmod(launcher, 0o755);
  return root;
}

/**
 * why: the emulator keeps crash dumps in `/tmp/android-<user>/emu-crash-<version>.db`, shared with
 * Android Studio, and `-crash-report-mode never` deletes the ones in the database it reads.
 * Returns the shared `completed/` folder of the installed emulator.
 */
async function sharedCrashCompletedDir(sdk: AndroidSdkPaths): Promise<string> {
  const { stdout } = await runSdkTool(sdk.emulator, ["-version"]);
  const version = /emulator version (\d+\.\d+\.\d+)/.exec(stdout)?.[1];
  if (version === undefined) {
    throw new Error(`could not read the emulator version from: ${stdout}`);
  }
  return join("/tmp", `android-${userInfo().username}`, `emu-crash-${version}.db`, "completed");
}

/** why: the test removes only the folders it created, so it needs the topmost one that was missing. */
function firstMissingAncestor(path: string): string | undefined {
  let missing: string | undefined;
  for (let dir = path; !existsSync(dir); dir = dirname(dir)) {
    missing = dir;
  }
  return missing;
}

interface CrashDump {
  readonly completedDir: string;
  readonly createdRoot: string | undefined;
  readonly id: string;
  readonly planted: string;
}

/** why: the planted dump needs crashpad's database xattrs, which only macOS's `xattr` writes; elsewhere there is no dump and the rest of the smoke test still runs. */
async function crashDumpTarget(sdk: AndroidSdkPaths): Promise<CrashDump | undefined> {
  if (process.platform !== "darwin") return undefined;
  const completedDir = await sharedCrashCompletedDir(sdk);
  const id = randomUUID();
  return {
    completedDir,
    createdRoot: firstMissingAncestor(completedDir),
    id,
    planted: join(completedDir, `${id}.dmp`),
  };
}

/** why: crashpad skips a report file without its database xattrs, so a plain file would never be read, let alone deleted. */
async function plantCrashDump(dump: CrashDump | undefined): Promise<void> {
  if (dump === undefined) return;
  await mkdir(dump.completedDir, { recursive: true });
  await writeFile(dump.planted, "simlock slow-lane crash dump marker");
  await execFileAsync("xattr", [
    "-w",
    "org.chromium.crashpad.database.uuid",
    dump.id,
    dump.planted,
  ]);
  await execFileAsync("xattr", [
    "-w",
    "org.chromium.crashpad.database.creation_time",
    String(Math.floor(Date.now() / 1000)),
    dump.planted,
  ]);
}

/** why: with no dump planted there is nothing the lease could have deleted. */
function crashDumpKept(dump: CrashDump | undefined): boolean {
  return dump === undefined || existsSync(dump.planted);
}

async function removeCrashDump(dump: CrashDump | undefined): Promise<void> {
  if (dump === undefined) return;
  await rm(dump.planted, { force: true });
  if (dump.createdRoot !== undefined) {
    await rm(dump.createdRoot, { recursive: true, force: true });
  }
}

async function avdManagerList(sdk: AndroidSdkPaths): Promise<string[]> {
  const { stdout } = await runSdkTool(sdk.avdmanager, ["list", "avd"]).catch(() => ({
    stdout: "",
  }));
  return [...stdout.matchAll(/Name:\s*(\S+)/g)].map((match) => match[1] as string);
}

interface AndroidCatalogOutput {
  readonly platforms: readonly {
    readonly platform: string;
    readonly models: readonly string[];
    readonly runtimes: readonly string[];
    readonly modelClasses: Readonly<Record<string, string>>;
    readonly modelAliases: Readonly<Record<string, readonly string[]>>;
    readonly images?: readonly { runtime: string; tag: string; abi: string }[];
  }[];
}

function checkCatalog(sdk: AndroidSdkPaths, output: AndroidCatalogOutput): void {
  const android = output.platforms.find((platform) => platform.platform === "android");
  if (android === undefined) {
    throw new Error("simlock catalog reported no android platform -- SDK discovery failed");
  }
  expect(android.models.length).toBeGreaterThan(0);
  expect(android.modelClasses["Pixel 8"]).toBe("phone");
  expect(android.modelClasses["Television (1080p)"]).toBe("tv");

  const images = android.images ?? [];
  expect(images.length, "expected the installed system images to be listed").toBeGreaterThan(0);
  for (const image of images) {
    expect(android.runtimes).toContain(image.runtime);
    const path = join(sdk.root, "system-images", `android-${image.runtime}`, image.tag, image.abi);
    expect(existsSync(path), `listed image ${JSON.stringify(image)} is not installed`).toBe(true);
  }

  expect(android.models[0]).toBe("Pixel 9");
  expect(android.modelClasses["Pixel 9"]).toBe("phone");
  expect(android.modelAliases["Pixel 9"]).toEqual(["pixel_9"]);
}

// why: Real emulator boots are slow and this SDK layout is host-specific, so this lane is
// gated on an actually-discoverable Android SDK rather than just `process.platform`.
describe.skipIf(ANDROID_SDK === undefined)(
  "Android smoke (real emulator/adb)",
  { tags: ["slow", "android"] },
  () => {
    it(
      "catalog lists Simlock's Pixel 9 first, a cold lease of Pixel 9 boots a real emulator with the library screen size and, on macOS, leaves a dump in the user's shared crash database alone, and a released emulator is deleted from the root and from avdmanager with no crash or false provenance finding",
      { timeout: 420_000 },
      async () => {
        const sdk = requireAndroidSdk();
        const env = await withDaemon({
          driver: "real",
          // why: a learned warm kind would re-boot the emulator the idle shutdown just stopped.
          configOverrides: { idle: { shutdownAfterMs: 300 }, warmPool: { learn: false } },
        });
        const { adbServerPort } = env;
        if (adbServerPort === undefined) {
          throw new Error("the real-SDK lane must allocate its own adb server port");
        }
        const crashDump = await crashDumpTarget(sdk);
        try {
          await plantCrashDump(crashDump);
          const catalog = await env.cli(["catalog", "--json", "--platform", "android"]);
          expect(catalog.code).toBe(0);
          checkCatalog(sdk, catalog.json as AndroidCatalogOutput);

          const lease = await env.cli(
            [
              "lease",
              "--platform",
              "android",
              "--device",
              "Pixel 9",
              "--agent-id",
              "android-smoke",
              "--detach",
            ],
            { timeout: DEVICE_READY_MS },
          );
          expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
          const grant = lease.json as {
            device: { address: string; driverDeviceId: string };
            environment: Record<string, string>;
            lease: { id: string };
          };
          // why: the driver device id names the device's own folder, `<root>/<id>/simlock.avd`; every copy's AVD is called `simlock`.
          const avdName = grant.device.driverDeviceId;
          const avdFolder = join(env.home, "devices", "android", avdName);

          // why: Without this, a holder's `adb` talks to the shared server, which by design
          // cannot see a Simlock emulator at all (ADR 0001, decision 7).
          expect(grant.environment).toEqual({
            ANDROID_ADB_SERVER_PORT: String(adbServerPort),
            ANDROID_SERIAL: grant.device.address,
          });

          // why: `simlock adb` is the same scoping, made for the caller, and the refusals are
          // what keep the wrapper from handing back the capability containment removed.
          const wrapped = await env.cli(["adb", "devices"]);
          expect(wrapped.code, `simlock adb failed: ${wrapped.stderr}`).toBe(0);
          expect(wrapped.stdout).toContain("emulator-");

          const size = await env.cli(["adb", "-s", grant.device.address, "shell", "wm", "size"]);
          expect(size.stdout).toContain("Physical size: 1080x2424");
          const density = await env.cli([
            "adb",
            "-s",
            grant.device.address,
            "shell",
            "wm",
            "density",
          ]);
          expect(density.stdout).toContain("Physical density: 420");

          // why: the lease is up, so no dialog blocked the boot, and the launch must have left the user's shared crash database alone.
          expect(
            crashDumpKept(crashDump),
            "the lease deleted a dump in the user's shared crash db",
          ).toBe(true);

          const refused = await env.cli(["adb", "kill-server"]);
          expect(refused.code, "simlock adb kill-server must be refused, not run").toBe(2);
          expect(refused.error?.code).toBe("USAGE");

          // why: The adb serial (e.g. "emulator-5554") is a driver-internal detail simlock
          // deliberately keeps opaque outside drivers/android (architecture.md #2) --
          // the grant names simlock's own AVD, not the adb serial, so this only
          // asserts that *an* emulator is actually online, not which one by serial.
          const onlineSerials = await adbDevices(sdk, adbServerPort);
          expect(
            onlineSerials.length,
            "expected at least one booted emulator visible to Simlock's own adb server",
          ).toBeGreaterThan(0);

          // why: Ownership is root membership, not a name: the AVD must be inside the root this
          // env's Simlock owns, and must not be in the user's own AVD home at all.
          expect(
            existsSync(join(avdFolder, "simlock.avd")),
            "expected the AVD to live inside Simlock's own device root",
          ).toBe(true);
          const avdNames = await avdManagerList(sdk);
          expect(
            avdNames.includes("simlock") || avdNames.includes(avdName),
            "a Simlock AVD must not appear in the user's own AVD home",
          ).toBe(false);

          const release = await env.cli(["release", grant.lease.id]);
          expect(release.code, `release failed: ${release.stderr}`).toBe(0);

          // why: a released emulator is deleted, never wiped and kept: its state, its AVD folder and its avdmanager entry all go.
          await waitFor(
            async () => {
              const rows = (await env.cli(["list", "--devices"])).json as {
                driverDeviceId: string;
                state: string;
              }[];
              return rows.some((row) => row.driverDeviceId === avdName && row.state === "deleted");
            },
            { timeout: 120_000, interval: 500, label: "device deleted after release" },
          );
          expect(existsSync(avdFolder), "the released emulator's folder is gone").toBe(false);
          expect((await avdManagerList(sdk)).includes(avdName)).toBe(false);

          // why: `doctor` must not crash on a deleted device nor report it as drift.
          const doctorReport = await env.cli(["doctor"]);
          expect(doctorReport.code).toBe(0);
          const findings = (
            doctorReport.json as { findings: { kind: string; deviceId?: string }[] }
          ).findings;
          const devices = (await env.cli(["list", "--devices"])).json as {
            id: string;
            driverDeviceId: string;
          }[];
          const registryId = devices.find((device) => device.driverDeviceId === avdName)?.id;
          expect(
            findings.filter((finding) => finding.deviceId === registryId),
            "a deleted emulator must produce no finding",
          ).toEqual([]);

          const seeds = (
            doctorReport.json as { sources: { kind: string; platform: string }[] }
          ).sources.filter((source) => source.platform === "android" && source.kind === "seed");
          expect(seeds, "doctor lists the Android seed the lease was copied from").toHaveLength(1);

          const list = await env.cli(["list", "--devices"]);
          expect(list.code).toBe(0);

          // why: ADR 0059: the worker with real drivers holds the machine's worker lock while it runs and frees it at its stop.
          const lockFolder = defaultWorkerLockPath(
            process.platform,
            process.getuid?.() ?? 0,
            tmpdir(),
          );
          const owner = JSON.parse(await readFile(join(lockFolder, "owner.json"), "utf8")) as {
            folder: string;
            pid: number;
          };
          expect(owner.folder).toBe(env.dataDirectory);
          expect(() => process.kill(owner.pid, 0)).not.toThrow();
          const stopped = await env.cli(["daemon", "stop"]);
          expect(stopped.code).toBe(0);
          // why: `daemon stop` returns once the stop is asked for; the release runs at the end of the daemon's dispose.
          await waitFor(() => !existsSync(lockFolder), {
            timeout: 60_000,
            label: "daemon stop left the worker lock behind",
          });
        } finally {
          await removeCrashDump(crashDump);
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );
    it(
      "two plain leases of Pixel 9 at once, with no android.emulator setting, run with no window and are copies of one seed, a file written on one is absent from the next lease, and a released copy's folder is gone",
      { timeout: 900_000 },
      async () => {
        const env = await withDaemon({
          driver: "real",
          // why: B4: no `android.emulator` override, so the leases run under the defaults: no window, and `gpu` unset, where a window would make `auto` draw on the host too and only the trial's answer is proved (B14).
          configOverrides: {
            idle: { shutdownAfterMs: 300 },
            warmPool: { learn: false },
          },
        });
        try {
          const root = join(env.home, "devices", "android");
          const lease = async (agent: string) => {
            const granted = await env.cli(
              [
                "lease",
                "--platform",
                "android",
                "--device",
                "Pixel 9",
                "--agent-id",
                agent,
                "--detach",
              ],
              { timeout: DEVICE_READY_MS },
            );
            expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
            return granted.json as {
              device: { address?: string; driverDeviceId: string };
              lease: { id: string };
            };
          };
          // why: a worker's `simlock adb` has no lease to aim at (`--lease` is a gateway's), and its adb server lists every emulator, so each call names the lease's own serial.
          const adbOn = (grant: { device: { address?: string } }, ...args: string[]) =>
            env.cli(["adb", "-s", grant.device.address ?? "", ...args]);

          const [first, second] = await Promise.all([lease("seed-one"), lease("seed-two")]);

          // why: a settle that runs beside the leases has a `seed_*` folder of its own under `sources/`, so the ready seeds are counted through `doctor`.
          const readySeeds = async () =>
            (
              (await env.cli(["doctor"])).json as {
                sources: { kind: string; platform: string }[];
              }
            ).sources.filter((source) => source.platform === "android" && source.kind === "seed");
          expect(await readySeeds(), "one seed serves both leases").toHaveLength(1);
          for (const grant of [first, second]) {
            expect(existsSync(join(root, grant.device.driverDeviceId, "simlock.avd"))).toBe(true);
          }
          for (const grant of [first, second]) {
            expect(
              await bootedFromSnapshot(root, grant.device.driverDeviceId),
              "a copy boots from the seed's snapshot",
            ).toBe(true);
          }
          // why: B4: a copy leased under the defaults runs with no window, which its emulator process's command line shows.
          const { stdout: processes } = await execFileAsync("ps", ["-axww", "-o", "command="]);
          for (const grant of [first, second]) {
            const port = /^emulator-(\d+)$/.exec(grant.device.address ?? "")?.[1];
            const launched = processes
              .split("\n")
              .filter((line) => /emulator|qemu/.test(line) && line.includes(`-port ${port}`));
            expect(launched.length, "the leased emulator's process is listed").toBeGreaterThan(0);
            expect(
              launched.some((line) => line.includes("-no-window")),
              `the emulator's command line carries -no-window: ${launched.join("\n")}`,
            ).toBe(true);
          }
          // why: B14: with `android.emulator.gpu` unset and `headless` true the default is `host-if-usable`, and on a Mac the trial finds the GPU usable, so a copy draws on it.
          if (process.platform === "darwin") {
            for (const grant of [first, second]) {
              const log = await readFile(
                join(root, grant.device.driverDeviceId, "simlock.avd", "emulator.log"),
                "utf8",
              );
              expectHostAdapter(log);
            }
          }
          const touched = await adbOn(first, "shell", "touch", "/data/local/tmp/t2");
          expect(touched.code, touched.stderr).toBe(0);

          for (const grant of [first, second]) {
            const release = await env.cli(["release", grant.lease.id]);
            expect(release.code, `release failed: ${release.stderr}`).toBe(0);
          }
          await waitFor(
            async () =>
              ![first, second].some((grant) => existsSync(join(root, grant.device.driverDeviceId))),
            { timeout: 120_000, interval: 500, label: "released copies' folders deleted" },
          );

          const third = await lease("seed-three");
          expect([first, second].map((grant) => grant.device.driverDeviceId)).not.toContain(
            third.device.driverDeviceId,
          );
          const listed = await adbOn(third, "shell", "ls", "/data/local/tmp/t2");
          expect(listed.code, "the file written on the first lease is not on a later one").not.toBe(
            0,
          );

          expect(
            await bootedFromSnapshot(root, third.device.driverDeviceId),
            "a later copy boots from the seed's snapshot",
          ).toBe(true);
          await env.cli(["release", third.lease.id]);
          await waitFor(async () => !existsSync(join(root, third.device.driverDeviceId)), {
            timeout: 120_000,
            interval: 500,
            label: "third copy's folder deleted",
          });
          const doctorReport = await env.cli(["doctor"]);
          expect(doctorReport.code, doctorReport.stderr).toBe(0);
          const seeds = (
            doctorReport.json as {
              sources: { kind: string; platform: string; sizeBytes?: number }[];
            }
          ).sources.filter((source) => source.platform === "android" && source.kind === "seed");
          expect(seeds, "doctor lists one Android seed").toHaveLength(1);
          expect(seeds[0]?.sizeBytes ?? 0).toBeGreaterThan(0);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );
    // why: B7 on a real emulator, on a Mac like B14 (the trial's answer for an emulator that draws in software is the claim, and only a Mac was measured).
    it.skipIf(process.platform !== "darwin")(
      "a worker whose emulator draws in software says so, and serves the lease from a seed made under auto",
      { timeout: 900_000 },
      async () => {
        const softwareSdk = await softwareDrawingSdk(requireAndroidSdk().root);
        const env = await withDaemon({
          driver: "real",
          // why: B14's settings, with an SDK whose launcher swaps `-gpu host` for a software mode.
          configOverrides: {
            android: { emulator: { headless: true } },
            idle: { shutdownAfterMs: 300 },
            warmPool: { learn: false },
          },
          extraEnv: { ANDROID_HOME: softwareSdk, ANDROID_SDK_ROOT: softwareSdk },
        });
        try {
          const root = join(env.home, "devices", "android");
          const granted = await env.cli(
            [
              "lease",
              "--platform",
              "android",
              "--device",
              "Pixel 9",
              "--agent-id",
              "software-check",
              "--detach",
            ],
            // why: the seed takes three starts (the trial under `host`, stopped at its adapter line within seconds, then the two boots of a seed under `auto`) and the lease's copy a fourth: the whole boots are those of any first lease, `DEVICE_READY_MS`, plus a minute for the trial.
            { timeout: DEVICE_READY_MS + 60_000 },
          );
          expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
          const grant = granted.json as {
            device: { driverDeviceId: string };
            lease: { id: string };
          };

          const seeds = await readdir(join(root, "sources"));
          const made = [];
          for (const seed of seeds) {
            const config = join(root, "sources", seed, "simlock.avd", "config.ini");
            if (existsSync(config)) made.push(await readFile(config, "utf8"));
          }
          expect(made, "one seed").toHaveLength(1);
          expect(made[0], "the seed was made under auto").toMatch(autoRecord);

          expect(await bootedFromSnapshot(root, grant.device.driverDeviceId)).toBe(true);
          expect(
            await readFile(
              join(root, grant.device.driverDeviceId, "simlock.avd", "config.ini"),
              "utf8",
            ),
            "the copy starts under auto",
          ).toMatch(autoRecord);

          const log = await readFile(env.logPath, "utf8");
          expect(log, "the daemon log says the check found software").toMatch(
            /Android host GPU check: not usable.*the emulator drew with .*SwiftShader/i,
          );
          const doctor = await env.cli(["doctor"], { timeout: 60_000 });
          const codes = (doctor.json as { findings: { code?: string }[] }).findings.map(
            (finding) => finding.code,
          );
          expect(codes, "doctor lists the advisory").toContain("host-gpu-not-usable");

          await env.cli(["release", grant.lease.id]);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
          await rm(softwareSdk, { recursive: true, force: true });
        }
      },
    );
    it(
      "android.emulator.cores: a Pixel 9 lease made with cores 2 prints 2 for nproc, and so does a lease of a baseline saved after the change, both without a cold-boot fallback",
      { timeout: 1_800_000 },
      async () => {
        const quiet = { idle: { shutdownAfterMs: 300 }, warmPool: { learn: false } };
        const lease = async (env: TestEnv, agent: string, extra: readonly string[]) => {
          const granted = await env.cli(
            ["lease", "--platform", "android", ...extra, "--agent-id", agent, "--detach"],
            { timeout: DEVICE_READY_MS },
          );
          expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
          const grant = granted.json as {
            device: { address?: string; driverDeviceId: string };
            lease: { id: string };
          };
          // why: read before the lease ends, since a released copy's folder is deleted.
          const loaded = await bootedFromSnapshot(
            join(env.home, "devices", "android"),
            grant.device.driverDeviceId,
          );
          expect(loaded, "the copy boots from its snapshot, not cold").toBe(true);
          const nproc = await env.cli(["adb", "-s", grant.device.address ?? "", "shell", "nproc"]);
          return { grant, nproc: nproc.stdout.trim() };
        };
        // why: the next daemon of this test cannot start while this one holds the machine's worker lock (ADR 0059), and `nuke` leaves the daemon running; so it stops the daemon and waits for the lock.
        const nuke = async (env: TestEnv) => {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
          await env.cli(["daemon", "stop"]).catch(() => undefined);
          const lockFolder = defaultWorkerLockPath(
            process.platform,
            process.getuid?.() ?? 0,
            tmpdir(),
          );
          await waitFor(() => !existsSync(lockFolder), {
            timeout: 60_000,
            label: "daemon stop left the worker lock behind",
          });
        };

        const withCores = await withDaemon({
          driver: "real",
          configOverrides: { ...quiet, android: { emulator: { cores: 2 } } },
        });
        try {
          const made = await lease(withCores, "cores-new", ["--device", "Pixel 9"]);
          expect(made.nproc).toBe("2");
        } finally {
          await nuke(withCores);
        }

        // why: a device leased with cores unset has 4 cores; saved as a baseline after the change it must have 2 and still boot from its snapshot.
        const unset = await withDaemon({ driver: "real", configOverrides: quiet });
        try {
          const before = await lease(unset, "cores-before", ["--device", "Pixel 9"]);
          expect(before.nproc).toBe("4");
          await unset.withConfig({ android: { emulator: { cores: 2 } } }, async () => {
            // why: the restart leaves the lease's emulator running, but adb lists it again only a moment after the daemon answers (first run: `sync` found no `emulator-5588` 138 ms after the restart); a save made before that fails with BASELINE_SAVE_FAILED.
            await waitFor(
              async () =>
                (
                  await unset.cli(["adb", "-s", before.grant.device.address ?? "", "get-state"])
                ).stdout.trim() === "device",
              {
                timeout: 60_000,
                interval: 1_000,
                label: "adb lists the lease's emulator again after the restart",
              },
            );
            const saved = await unset.cli(
              ["baseline", "save", "cores-baseline", "--lease", before.grant.lease.id],
              { timeout: 600_000 },
            );
            expect(saved.code, `baseline save failed: ${saved.stderr}`).toBe(0);
            const copy = await lease(unset, "cores-copy", ["--baseline", "cores-baseline"]);
            expect(copy.nproc).toBe("2");
          });
        } finally {
          await nuke(unset);
        }
      },
    );
    // why: ADR 0118 (#2318): an automated test device image runs only when a lease names its tag; it is skipped on a host without the image for its CPU, which only Apple silicon has.
    it.skipIf(
      ANDROID_SDK === undefined ||
        process.arch !== "arm64" ||
        !existsSync(join(ANDROID_SDK.root, "system-images", "android-36", "aosp_atd", "arm64-v8a")),
    )(
      "a lease with --image-tag aosp_atd is granted on that image, and simlock adb installs a test APK and starts it",
      { timeout: 420_000 },
      async () => {
        const env = await withDaemon({
          driver: "real",
          configOverrides: { idle: { shutdownAfterMs: 300 }, warmPool: { learn: false } },
        });
        try {
          const lease = await env.cli(
            [
              "lease",
              "--platform",
              "android",
              "--device",
              "Pixel 9",
              "--os",
              "36",
              "--image-tag",
              "aosp_atd",
              "--agent-id",
              "android-atd",
              "--detach",
            ],
            { timeout: DEVICE_READY_MS },
          );
          expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
          const grant = lease.json as {
            device: { address: string; spec: { imageTag?: string } };
            lease: { id: string };
          };
          expect(grant.device.spec.imageTag).toBe("aosp_atd");

          const adbOn = (...args: string[]) =>
            env.cli(["adb", "-s", grant.device.address, ...args]);
          const flavor = await adbOn("shell", "getprop", "ro.build.flavor");
          expect(flavor.stdout.trim().startsWith("sdk_slim"), flavor.stdout).toBe(true);

          const apk = fileURLToPath(
            new URL("./fixtures/appduct/android/AppductPlayground.apk", import.meta.url),
          );
          const installed = await adbOn("install", apk);
          expect(installed.stdout, installed.stderr).toContain("Success");
          const started = await adbOn(
            "shell",
            "am",
            "start",
            "-W",
            "-n",
            "com.callstack.appduct.playground/com.callstack.appduct.playground.MainActivity",
          );
          expect(started.stdout, started.stderr).toContain("Status: ok");
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );

    it(
      "android.dnsServers: a Pixel 9 lease made after the setting, from a seed made before it, is started with -dns-server and the configured servers, and its guest resolves no name when they answer nothing",
      { timeout: 900_000 },
      async () => {
        // why: TEST-NET-1 addresses nothing answers, so the case needs no VPN or network and a name the host's DNS resolves fails in the guest only if the guest asks these servers.
        const servers = "192.0.2.1,192.0.2.2";
        const env = await withDaemon({
          driver: "real",
          configOverrides: {
            android: { emulator: { headless: true } },
            idle: { shutdownAfterMs: 300 },
            warmPool: { learn: false },
          },
        });
        const lease = async (agent: string) => {
          const granted = await env.cli(
            [
              "lease",
              "--platform",
              "android",
              "--device",
              "Pixel 9",
              "--agent-id",
              agent,
              "--detach",
            ],
            { timeout: DEVICE_READY_MS },
          );
          expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
          return granted.json as {
            device: { address?: string; driverDeviceId: string };
            lease: { id: string };
          };
        };
        try {
          // why: the setting does not make a seed stale, so the copy leased after it boots from a seed snapshot made without it, as an operator's existing seed would.
          const before = await lease("dns-before");
          expect((await env.cli(["release", before.lease.id])).code).toBe(0);

          await env.withConfig({ android: { dnsServers: servers } }, async () => {
            const after = await lease("dns-after");
            const address = after.device.address ?? "";
            const port = /^emulator-(\d+)$/.exec(address)?.[1];
            expect(port, `the serial ${address} names a console port`).toBeDefined();

            const { stdout } = await execFileAsync("ps", ["-axww", "-o", "command="]);
            const launched = stdout
              .split("\n")
              .filter((line) => /emulator|qemu/.test(line) && line.includes(`-port ${port}`));
            expect(launched.length, "the leased emulator's process is listed").toBeGreaterThan(0);
            expect(
              launched.some((line) => line.includes(`-dns-server ${servers}`)),
              `the emulator's command line carries -dns-server ${servers}: ${launched.join("\n")}`,
            ).toBe(true);
            // why: a snapshot that does not load cold-boots the same disk, which follows -dns-server too, so only the log shows the copy ran from the seed made before the setting.
            expect(
              await bootedFromSnapshot(
                join(env.home, "devices", "android"),
                after.device.driverDeviceId,
              ),
              "the copy boots from the seed's snapshot, not cold",
            ).toBe(true);

            const lookup = await env.cli(
              ["adb", "-s", address, "shell", "ping", "-c", "1", "-W", "3", "example.com"],
              { timeout: 60_000 },
            );
            expect(`${lookup.stdout}${lookup.stderr}`).toMatch(/unknown host/i);
          });
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );
    // why: #1631: a snapshot saved before the guest has a default network restores offline; a settled seed is saved with one, so a lease of the kind has `Active default network: <number>` when `simlock lease` returns. The settle starts soon after the first lease is granted (ADR 0119), so the case waits for it.
    it(
      "a lease of a kind whose seed was settled has a default network in dumpsys connectivity when simlock lease returns",
      { timeout: 2_400_000 },
      async () => {
        const env = await withDaemon({
          driver: "real",
          configOverrides: { idle: { shutdownAfterMs: 300 }, warmPool: { learn: false } },
        });
        try {
          const lease = async (agent: string) => {
            const granted = await env.cli(
              [
                "lease",
                "--platform",
                "android",
                "--device",
                "Pixel 9",
                "--agent-id",
                agent,
                "--detach",
              ],
              { timeout: DEVICE_READY_MS },
            );
            expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
            return granted.json as { device: { address?: string }; lease: { id: string } };
          };
          const first = await lease("settle-first");
          expect((await env.cli(["release", first.lease.id])).code).toBe(0);

          const settledSeeds = async (): Promise<number> => {
            const report = await env.cli(["doctor"]);
            return (
              report.json as { sources: { kind: string; platform: string; settled?: boolean }[] }
            ).sources.filter(
              (source) =>
                source.platform === "android" && source.kind === "seed" && source.settled === true,
            ).length;
          };
          await waitFor(async () => (await settledSeeds()) === 1, {
            timeout: 1_800_000,
            interval: 15_000,
            label: "the worker settled its Android seed",
          });

          const second = await lease("settle-second");
          const dumpsys = await env.cli([
            "adb",
            "-s",
            second.device.address ?? "",
            "shell",
            "dumpsys",
            "connectivity",
          ]);
          expect(dumpsys.stdout).toMatch(/Active default network: \d+/);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );
    // why: #1690: qemu starts the host's one `netsimd` in the first emulator's group, and every emulator's network goes through it; the SIGKILL fallback of `AndroidEmulator.shutdown` (the emulator ignores `emu kill`) must leave it running. A plain `emu kill` ends qemu without a signal, so the case freezes the netsimd-owning qemu to reach the fallback.
    it.skipIf(process.platform === "win32")(
      "releasing an Android emulator that ignores emu kill (SIGKILL fallback) leaves the host's netsimd running and the other emulator reaching the host",
      { timeout: 1_500_000 },
      async () => {
        const env = await withDaemon({
          driver: "real",
          configOverrides: { idle: { shutdownAfterMs: 300 }, warmPool: { learn: false } },
        });
        try {
          const lease = async (agent: string) => {
            const granted = await env.cli(
              [
                "lease",
                "--platform",
                "android",
                "--device",
                "Pixel 9",
                "--agent-id",
                agent,
                "--detach",
              ],
              { timeout: DEVICE_READY_MS },
            );
            expect(granted.code, `lease failed: ${granted.stderr}`).toBe(0);
            return granted.json as {
              device: { address?: string; driverDeviceId: string };
              lease: { id: string };
            };
          };
          const netsimdPids = async (): Promise<number[]> => {
            const { stdout } = await execFileAsync("pgrep", ["-x", "netsimd"]).catch(() => ({
              stdout: "",
            }));
            return stdout
              .split("\n")
              .filter((line) => line.trim() !== "")
              .map(Number);
          };
          // why: the qemu process of an emulator is found by the console port on its command line (`emulator-<port>` is the serial).
          const qemuPidOf = async (grant: { device: { address?: string } }): Promise<number> => {
            const port = /(\d+)$/.exec(grant.device.address ?? "")?.[1];
            const { stdout } = await execFileAsync("ps", ["-axo", "pid=,command="]);
            const match = stdout
              .split("\n")
              .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
              .find(
                (m) =>
                  m !== null &&
                  /qemu-system/.test(m[2] ?? "") &&
                  new RegExp(`-ports? ${port}\\b`).test(m[2] ?? ""),
              );
            if (match === undefined || match === null) {
              throw new Error(`no qemu process found for ${grant.device.address}`);
            }
            return Number(match[1]);
          };
          const [first, second] = await Promise.all([lease("netsimd-one"), lease("netsimd-two")]);
          const before = await netsimdPids();
          expect(before.length, "two running emulators have started a netsimd").toBeGreaterThan(0);

          const qemus = new Map([
            [await qemuPidOf(first), first],
            [await qemuPidOf(second), second],
          ]);
          const owner = (
            await Promise.all(
              before.map(async (pid) => {
                const { stdout } = await execFileAsync("ps", ["-o", "pgid=", "-p", String(pid)]);
                return Number(stdout.trim());
              }),
            )
          ).find((pgid) => qemus.has(pgid));
          if (owner === undefined) {
            throw new Error(
              `netsimd runs in no leased emulator's group; qemu pids ${[...qemus.keys()].join(",")}`,
            );
          }
          const victim = qemus.get(owner) as typeof first;
          const survivor = victim === first ? second : first;
          try {
            // why: a stopped qemu cannot answer `emu kill`, so the exit wait times out and `shutdown` SIGKILLs.
            process.kill(owner, "SIGSTOP");
            const release = await env.cli(["release", victim.lease.id], { timeout: 400_000 });
            expect(release.code, `release failed: ${release.stderr}`).toBe(0);
            await waitFor(
              async () =>
                !existsSync(join(env.home, "devices", "android", victim.device.driverDeviceId)),
              // why: the folder goes after the 180 s exit wait of `shutdown` times out.
              { timeout: 300_000, interval: 500, label: "released emulator's folder deleted" },
            );
          } finally {
            try {
              process.kill(owner, "SIGKILL");
            } catch {
              // why: the release already ended it.
            }
          }

          const alive = (await netsimdPids()).filter((pid) => before.includes(pid));
          expect(alive, "stopping one emulator ended the host's netsimd").toEqual(before);
          const ping = await env.cli([
            "adb",
            "-s",
            survivor.device.address ?? "",
            "shell",
            "ping",
            "-c",
            "1",
            "-W",
            "5",
            "10.0.2.2",
          ]);
          expect(
            ping.code,
            `the other emulator lost its network: ${ping.stdout}${ping.stderr}`,
          ).toBe(0);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );
  },
);
