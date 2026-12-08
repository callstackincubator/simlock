import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";

import { FakeClock } from "../../ports/clock/index.js";
import { FakeTcpProbe } from "../../ports/net/index.js";
import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import { NoopLogger, type Logger } from "../../ports/logging/index.js";
import type { ProcessHandle, ProcessResult } from "../../ports/process/index.js";
import type { ScriptedProcessExpectation } from "../../ports/process/testing.js";

import { portAllocatorFor } from "./console-ports.js";
import type { AndroidEmulatorLaunchOptions } from "./definition.js";
import { createPart, sources, seedHome, seedHarness } from "./test-seeds.js";
import {
  ANDROID_SDK_ROOT as sdk,
  avdDirectory,
  binaries,
  bootingAt,
  bootProbes,
  EmulatorExitingRunner,
  makingASeedFrom,
  makingTheSeed,
  installedImage,
  pixelDevices,
  processResult,
  seedEmulatorLine,
  seedStages,
  writeSeedFiles,
} from "./testing.js";

const copyHome = join(avdDirectory, "simlock_one");

/** why: the daemon after a restart: a new part over the same device folders and the same source table. */
function reopened(
  harness: Awaited<ReturnType<typeof seedHarness>>,
  expectations: readonly ScriptedProcessExpectation[],
  options: { readonly clock?: FakeClock; readonly seedLaunchInputs?: readonly string[] } = {},
) {
  const runner = new EmulatorExitingRunner([...expectations]);
  const part = createPart(harness.filesystem, runner, {
    ...options,
    database: harness.database,
    ids: ["four", "five", "six"],
  });
  return { ...part, runner };
}

class SizeFailureFilesystem extends MemoryFilesystem {
  override directorySize(): Promise<number> {
    return Promise.reject(new Error("EIO"));
  }
}

/** why: free space per volume, so a reservation on the wrong volume is seen: only the device root is short, every other path has room. */
class CopyRecordingFilesystem extends MemoryFilesystem {
  readonly copies: string[] = [];
  readonly volumesAsked: string[] = [];
  readonly #deviceRootFree: number;
  #failuresLeft: number;
  #gate: Promise<void> | undefined;
  #onCopyStarted: (() => void) | undefined;

  constructor(deviceRootFree: number, failFirstCopies = 0) {
    super();
    this.#deviceRootFree = deviceRootFree;
    this.#failuresLeft = failFirstCopies;
  }

  override diskFree(path: string): Promise<number> {
    this.volumesAsked.push(path);
    return Promise.resolve(path === avdDirectory ? this.#deviceRootFree : Number.MAX_SAFE_INTEGER);
  }

  /** why: holds every later copy open until the returned function is called, and resolves `started` when one has begun. */
  holdCopies(): { readonly started: Promise<void>; readonly release: () => void } {
    let release = () => {};
    this.#gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      this.#onCopyStarted = resolve;
    });
    return { started, release };
  }

  override async copyTree(from: string, to: string, options: { readonly timeoutMs: number }) {
    this.copies.push(to);
    this.#onCopyStarted?.();
    await this.#gate;
    if (this.#failuresLeft > 0) {
      this.#failuresLeft -= 1;
      throw new Error("cp: interrupted");
    }
    return super.copyTree(from, to, options);
  }
}

/** why: aborts a signal at the moment the make writes a file, so a test can land an abort between two commands where no process is running. */
class WriteHookFilesystem extends MemoryFilesystem {
  onWrite: ((path: string) => void) | undefined;

  override writeFileAtomic(
    path: string,
    ...rest: Parameters<MemoryFilesystem["writeFileAtomic"]> extends [string, ...infer Rest]
      ? Rest
      : never
  ) {
    this.onWrite?.(path);
    return super.writeFileAtomic(path, ...rest);
  }

  override writeFileInPlace(
    path: string,
    ...rest: Parameters<MemoryFilesystem["writeFileInPlace"]> extends [string, ...infer Rest]
      ? Rest
      : never
  ) {
    this.onWrite?.(path);
    return super.writeFileInPlace(path, ...rest);
  }
}

/** why: aborts a signal at the moment a folder is removed, so a test can land an abort between a stale seed's deletion and the make that follows. */
class RemoveHookFilesystem extends MemoryFilesystem {
  onRemove: ((path: string) => void) | undefined;

  override async rm(path: string, ...rest: unknown[]): Promise<void> {
    await super.rm(path, ...(rest as []));
    this.onRemove?.(path);
  }
}

/** why: holds the make of the seed open at its first filesystem step, so a test can add callers and abort a signal while it runs. */
class HeldMakeFilesystem extends CopyRecordingFilesystem {
  #gate: Promise<void> | undefined;
  #onStarted: (() => void) | undefined;

  holdMake(): { readonly started: Promise<void>; readonly release: () => void } {
    let release = () => {};
    this.#gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      this.#onStarted = resolve;
    });
    return { started, release };
  }

  override async mkdirp(path: string, options?: Parameters<MemoryFilesystem["mkdirp"]>[1]) {
    if (path === seedHome) {
      this.#onStarted?.();
      await this.#gate;
    }
    return super.mkdirp(path, options);
  }
}

class CopyFailureFilesystem extends MemoryFilesystem {
  readonly #message: string;

  constructor(message: string) {
    super();
    this.#message = message;
  }

  override copyTree(): Promise<void> {
    return Promise.reject(new Error(this.#message));
  }
}

/** why: Windows refuses to delete a file a process still holds; a killed emulator's qemu child holds the seed's disks for a moment after the kill (#1700). */
class BusySeedFilesystem extends MemoryFilesystem {
  override async rm(path: string): Promise<void> {
    if (path === seedHome) {
      const error = new Error(
        `EBUSY: resource busy or locked, unlink '${seedHome}/simlock.avd/cache.img'`,
      ) as NodeJS.ErrnoException;
      error.code = "EBUSY";
      throw error;
    }
    await super.rm(path);
  }
}

/** why: the order of a delete against an emulator's exit is what a failed make's cleanup depends on on Windows (#1765). */
class RecordingRemovalFilesystem extends MemoryFilesystem {
  readonly removed: string[] = [];

  override async rm(path: string): Promise<void> {
    this.removed.push(path);
    await super.rm(path);
  }
}

// why: a part of a decomposed module (ADR 0063) is tested through its own surface: these build
// `Seeds` directly over a memory filesystem and a scripted runner, with the real parts it takes.
describe("Seeds", () => {
  describe("seeds and copies", () => {
    it("makes one seed when two plain leases of one kind are provisioned at once", async () => {
      const madeHome = join(sources, "seed_three");
      const harness = await seedHarness([
        ...makingTheSeed(madeHome),
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
      ]);
      await writeSeedFiles(harness.filesystem, madeHome);

      const [first, second] = await Promise.all([
        harness.seeds.provision(harness.spec),
        harness.seeds.provision(harness.spec),
      ]);

      expect(harness.runner.calls.filter((call) => call.args[0] === "create")).toHaveLength(1);
      expect([first.deviceId, second.deviceId]).toEqual(["simlock_one", "simlock_two"]);
      await expect(
        harness.filesystem.exists(join(avdDirectory, "simlock_two", "simlock.avd")),
      ).resolves.toBe(true);
      const listed = await harness.seeds.listSources();
      expect(listed.filter((source) => source.orphan !== true)).toHaveLength(1);
    });

    it("tells why a seed is stale, cut to 300 characters, and clears the reason when the image and emulator match again", async () => {
      const imagePath = `${sdk}/system-images/android-34/google_apis/arm64-v8a`;
      const packageName = "system-images;android-34;google_apis;arm64-v8a";
      const revision = (number: string) => `Pkg.Revision=${number}\n`;
      const original = "Android emulator version 36.1.9";
      const cases = [
        {
          change: async (filesystem: MemoryFilesystem) =>
            filesystem.writeFileAtomic(`${imagePath}/source.properties`, revision("2")),
          emulatorVersion: original,
          mend: async (filesystem: MemoryFilesystem) =>
            filesystem.writeFileAtomic(`${imagePath}/source.properties`, revision("1")),
          reason: `system image ${packageName} changed from revision 1 to 2`,
        },
        {
          change: async (filesystem: MemoryFilesystem) => filesystem.rm(imagePath),
          emulatorVersion: original,
          mend: async (filesystem: MemoryFilesystem) => {
            await filesystem.mkdirp(imagePath);
            await filesystem.writeFileAtomic(`${imagePath}/source.properties`, revision("1"));
          },
          reason: `system image ${packageName} is not installed`,
        },
        {
          emulatorVersion: "Android emulator version 36.2.0",
          reason: `emulator changed from ${original} to Android emulator version 36.2.0`,
        },
        {
          emulatorVersion: "v".repeat(400),
          reason: `emulator changed from ${original} to ${"v".repeat(400)}`.slice(0, 300),
        },
        {
          emulatorVersion: original,
          reason: "android.emulator launch settings changed",
          seedLaunchInputs: ["headless=true", "gpu=auto"],
        },
      ] as const;

      for (const stale of cases) {
        const harness = await seedHarness(makingTheSeed());
        await harness.filesystem.writeFileAtomic(`${imagePath}/source.properties`, revision("1"));
        await harness.seeds.provision(harness.spec);
        if ("change" in stale) await stale.change(harness.filesystem);

        const changed = await reopened(
          harness,
          [processResult(binaries.emulator, ["-version"], stale.emulatorVersion)],
          "seedLaunchInputs" in stale ? { seedLaunchInputs: stale.seedLaunchInputs } : {},
        );
        await expect(changed.seeds.listSources()).resolves.toMatchObject([
          { id: "seed_two", staleReason: stale.reason },
        ]);

        if ("mend" in stale) await stale.mend(harness.filesystem);
        const mended = await reopened(harness, [
          processResult(binaries.emulator, ["-version"], original),
        ]);
        const [source] = await mended.seeds.listSources();
        expect(source).toMatchObject({ id: "seed_two" });
        expect(source).not.toHaveProperty("staleReason");
      }
    });

    it("destroys a stale seed and makes it again at the next provision", async () => {
      const harness = await seedHarness(makingTheSeed());
      await harness.seeds.provision(harness.spec);
      const newHome = join(sources, "seed_five");
      await writeSeedFiles(harness.filesystem, newHome);
      const newer = "Android emulator version 36.2.0";
      const later = await reopened(harness, [
        processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
        processResult(binaries.emulator, ["-version"], newer),
        ...makingTheSeed(newHome, newer),
        processResult(binaries.emulator, ["-version"], newer),
      ]);

      await later.seeds.provision(harness.spec);

      expect(await harness.filesystem.exists(seedHome)).toBe(false);
      expect(later.runner.calls.filter((call) => call.args[0] === "create")).toHaveLength(1);
      await expect(later.seeds.listSources()).resolves.toMatchObject([{ id: "seed_five" }]);
    });

    it("rejects with the signal's reason and starts no command after it when a caller aborts as the stale seed is destroyed", async () => {
      const filesystem = new RemoveHookFilesystem(Number.MAX_SAFE_INTEGER);
      const harness = await seedHarness(makingTheSeed(), { filesystem });
      await harness.seeds.provision(harness.spec);
      const newer = "Android emulator version 36.2.0";
      const later = await reopened(harness, [
        processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
        processResult(binaries.emulator, ["-version"], newer),
        ...makingTheSeed(join(sources, "seed_five"), newer),
      ]);
      const reason = new Error("stop");
      const controller = new AbortController();
      let callsAtAbort = -1;
      filesystem.onRemove = (path) => {
        if (path !== seedHome) return;
        callsAtAbort = later.runner.calls.length;
        controller.abort(reason);
      };

      await expect(
        later.seeds.provision(harness.spec, { signal: controller.signal }),
        "aborted as the stale seed was destroyed",
      ).rejects.toBe(reason);

      expect(callsAtAbort, "the stale seed was destroyed").toBeGreaterThan(-1);
      expect(
        later.runner.calls.slice(callsAtAbort).map((call) => call.args.join(" ")),
        "commands started after the abort",
      ).toEqual([]);
    });

    it("settles with the signal's reason only after a boot probe that ignores the signal has ended, when the emulator exits as the caller aborts", async () => {
      const stage = seedStages();
      const [spawned, bootCompleted, bootAnimation, avdPath] = stage.firstBoot as [
        ScriptedProcessExpectation,
        ScriptedProcessExpectation,
        ScriptedProcessExpectation,
        ScriptedProcessExpectation,
      ];
      const harness = await seedHarness([
        stage.version,
        stage.create,
        stage.devices,
        spawned,
        bootCompleted,
        bootAnimation,
        { ...avdPath, hangs: true },
      ]);
      const reason = new Error("stop");
      const controller = new AbortController();
      let outcome: unknown = "pending";
      void harness.seeds.provision(harness.spec, { signal: controller.signal }).then(
        () => (outcome = "resolved"),
        (error: unknown) => (outcome = error),
      );
      const index = (match: (call: { readonly args: readonly string[] }) => boolean) =>
        harness.runner.calls.findIndex(match);
      await vi.waitFor(() =>
        expect(index((call) => call.args.join(" ").endsWith("emu avd path"))).toBeGreaterThan(-1),
      );

      controller.abort(reason);
      harness.runner.handles[index((call) => call.args.includes("-avd"))]?.kill("SIGKILL");
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));

      expect(outcome, "the probe still runs").toBe("pending");

      harness.runner.handles[index((call) => call.args.join(" ").endsWith("emu avd path"))]?.kill(
        "SIGKILL",
      );

      await vi.waitFor(() => expect(outcome, "the probe ended").toBe(reason));
    });

    it("removes a seed's folder and row and throws when making it fails at any step", async () => {
      const stage = seedStages();
      const serial = "emulator-5586";
      const neverReady = [
        stage.devices,
        bootingAt(seedHome, ["-no-snapshot-load"], true)[0],
        processResult(
          binaries.adb,
          ["-s", serial, "shell", "getprop", "sys.boot_completed"],
          "0\n",
        ),
      ] as ScriptedProcessExpectation[];
      const stuckOff = [
        stage.devices,
        ...bootingAt(seedHome, ["-no-snapshot-load"], true),
        stage.sync,
        stage.powerOff,
        stage.probe,
        stage.kill,
      ];
      const cases = [
        {
          expectations: [
            stage.version,
            { ...stage.create, result: { code: 1, stderr: "no such package", stdout: "" } },
          ],
          message: "no such package",
        },
        {
          advance: 300_000,
          expectations: [stage.version, stage.create, ...neverReady],
          message:
            "Device failed to boot: seed_two: the first boot did not finish within 300000 ms",
        },
        {
          advance: 60_000,
          expectations: [stage.version, stage.create, ...stuckOff],
          killsEmulator: true,
          message: "Android seed seed_two did not power off within 60000ms",
        },
        {
          expectations: [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            stage.powerOff,
            ...bootingAt(seedHome, ["-no-snapshot-load"], true),
            { ...stage.save, result: { code: 1, stderr: "emulator gone", stdout: "" } },
          ],
          message: "Android seed seed_two: boot snapshot simlock_boot was not saved",
        },
        {
          expectations: [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            stage.powerOff,
            ...bootingAt(seedHome, ["-no-snapshot-load"], true),
            stage.save,
            processResult(binaries.adb, ["-s", serial, "emu", "avd", "snapshot", "list"], "\n"),
            stage.probe,
            stage.kill,
          ],
          message: "Android seed seed_two: boot snapshot simlock_boot was not saved",
        },
      ] as const;

      for (const failing of cases) {
        const clock = new FakeClock();
        const harness = await seedHarness(failing.expectations, { clock });
        // why: the stuck seed's emulator ignores `reboot -p`; only the 60 s deadline ends the wait.
        harness.runner.ignoresEmuKill = "killsEmulator" in failing;
        const provisioning = harness.seeds.provision(harness.spec);
        const outcome = expect(provisioning).rejects.toThrow(failing.message);
        if ("advance" in failing) {
          await vi.waitFor(() =>
            expect(
              harness.runner.calls.some(
                (call) => call.args.includes("sys.boot_completed") || call.args.includes("reboot"),
              ),
            ).toBe(true),
          );
          clock.advance(failing.advance);
        }
        await outcome;

        if ("killsEmulator" in failing) {
          expect(
            harness.runner.calls.some((call) => call.args.includes("kill")),
            "the seed's emulator was asked to quit by its path",
          ).toBe(true);
        }
        const emulators = harness.runner.calls.flatMap((call, index) =>
          call.args.includes("-avd") ? [index] : [],
        );
        for (const emulator of emulators) {
          let exited = false;
          void harness.runner.handles[emulator]?.wait().then(() => {
            exited = true;
          });
          await vi.waitFor(() => expect(exited, "the seed's emulator was killed").toBe(true));
        }
        expect(await harness.filesystem.exists(seedHome)).toBe(false);
        await expect(harness.seeds.listSources()).resolves.toEqual([]);
        expect(harness.database.prepare("SELECT 1 FROM android_source_data").all()).toEqual([]);
      }
    });

    it("a seed make whose first boot times out fails naming the last lines of the emulator's log, which the removal of the seed's folder deletes", async () => {
      const stage = seedStages();
      const serial = "emulator-5586";
      const logPath = join(seedHome, "simlock.avd", "emulator.log");
      // why: what an emulator that hangs on its first boot leaves in its log; the make's failure is the only place left to read it.
      const logged = [
        "INFO         | Android emulator version 36.1.9.0 (build_id 13823996) (CL:N/A)",
        "WARNING      | hostapd: unable to bind the Wi-Fi socket",
        "ERROR        | gfxstream: the host GPU did not answer",
      ];
      const clock = new FakeClock();
      const harness = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          bootingAt(seedHome, ["-no-snapshot-load"], true)[0],
          processResult(
            binaries.adb,
            ["-s", serial, "shell", "getprop", "sys.boot_completed"],
            "0\n",
          ),
        ] as ScriptedProcessExpectation[],
        { clock },
      );
      const provisioning = harness.seeds.provision(harness.spec);
      provisioning.catch(() => undefined);
      await vi.waitFor(() =>
        expect(harness.runner.calls.some((call) => call.args.includes("sys.boot_completed"))).toBe(
          true,
        ),
      );
      await harness.filesystem.writeFileInPlace(logPath, `${logged.join("\n")}\n`, { mode: 0o600 });
      clock.advance(300_000);

      const error: unknown = await provisioning.then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toMatchObject({
        name: "BootTimeoutError",
        message: expect.stringContaining(
          "Device failed to boot: seed_two: the first boot did not finish within 300000 ms",
        ),
      });
      for (const line of logged) {
        expect((error as Error).message, `the error names the log line "${line}"`).toContain(line);
      }
      expect(await harness.filesystem.exists(logPath), "the log outlived the failed make").toBe(
        false,
      );
    });

    it("rejects with the signal's reason, with the emulator gone, folder and row removed, the port free and no command started after, when a caller aborts provision during the make", async () => {
      const stage = seedStages();
      const serial = "emulator-5586";
      const hangs = (expectation: ScriptedProcessExpectation): ScriptedProcessExpectation => ({
        ...expectation,
        hangs: true,
      });
      const probe = (calls: readonly { readonly args: readonly string[] }[]) =>
        calls.filter((call) => call.args.includes("sys.boot_completed")).length;
      const hangingProbe = hangs(
        processResult(binaries.adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"]),
      );
      type Call = { readonly args: readonly string[] };
      const cases: readonly {
        readonly during: string;
        readonly expectations: (ignoreKills: () => void) => ScriptedProcessExpectation[];
        readonly ignoresEmuKill?: true;
        readonly reached: (calls: readonly Call[]) => boolean;
      }[] = [
        {
          during: "avdmanager create",
          expectations: () => [stage.version, hangs(stage.create)],
          reached: (calls) => calls.some((call) => call.args[0] === "create"),
        },
        {
          during: "the first boot's wait for the device",
          expectations: () => [
            stage.version,
            stage.create,
            stage.devices,
            stage.firstBoot[0] as ScriptedProcessExpectation,
            hangingProbe,
          ],
          reached: (calls) => probe(calls) === 1,
        },
        {
          during: "the pause between two boot probes",
          expectations: () => [
            stage.version,
            stage.create,
            stage.devices,
            stage.firstBoot[0] as ScriptedProcessExpectation,
            processResult(
              binaries.adb,
              ["-s", serial, "shell", "getprop", "sys.boot_completed"],
              "0\n",
            ),
          ],
          reached: (calls) => probe(calls) === 1,
        },
        {
          during: "sync",
          expectations: () => [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            hangs(stage.sync),
          ],
          reached: (calls) => calls.some((call) => call.args.includes("sync")),
        },
        {
          during: "the wait for power-off",
          expectations: (ignoreKills) => [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            { ...stage.powerOff, onSpawn: ignoreKills },
          ],
          reached: (calls) => calls.some((call) => call.args.includes("reboot")),
        },
        {
          during: "the second boot's wait",
          expectations: () => [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            stage.powerOff,
            stage.secondBoot[0] as ScriptedProcessExpectation,
            hangingProbe,
          ],
          reached: (calls) => probe(calls) === 2,
        },
        {
          during: "the snapshot save",
          expectations: () => [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            stage.powerOff,
            ...stage.secondBoot,
            hangs(stage.save),
          ],
          reached: (calls) => calls.some((call) => call.args.includes("save")),
        },
        {
          during: "the wait for the emulator's exit after the save",
          expectations: (ignoreKills) => [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            stage.powerOff,
            ...stage.secondBoot,
            stage.save,
            stage.list,
            stage.probe,
            { ...stage.kill, onSpawn: ignoreKills },
          ],
          reached: (calls) => calls.some((call) => call.args.includes("kill")),
        },
      ];

      for (const aborting of cases) {
        // eslint-disable-next-line prefer-const -- why: the expectations name the harness that is built from them.
        let harness: Awaited<ReturnType<typeof seedHarness>>;
        harness = await seedHarness(
          aborting.expectations(() => {
            harness.runner.ignoresEmuKill = true;
          }),
        );
        // why: a real emulator exits a moment after its SIGKILL, so a make that rejects without waiting for the exit rejects while the emulator still runs.
        let emulators = 0;
        let exitedEmulators = 0;
        const spawn = harness.runner.spawn.bind(harness.runner);
        harness.runner.spawn = (command, args, options) => {
          const handle = spawn(command, args, options);
          if (args.includes("-avd")) {
            emulators += 1;
            void handle.wait().then(() => (exitedEmulators += 1));
            const kill = handle.kill.bind(handle);
            handle.kill = (signal) => void setImmediate(() => kill(signal));
          }
          return handle;
        };
        const controller = new AbortController();
        const reason = new Error(`stop during ${aborting.during}`);
        let outcome: unknown = "pending";
        let goneAtSettle = false;
        void harness.seeds.provision(harness.spec, { signal: controller.signal }).then(
          () => (outcome = "resolved"),
          (error: unknown) => {
            goneAtSettle = emulators === exitedEmulators;
            outcome = error;
          },
        );
        await vi.waitFor(() => expect(aborting.reached(harness.runner.calls)).toBe(true));
        // why: the call is recorded as it starts, and the wait on it begins a turn later.
        await new Promise((resolve) => setImmediate(resolve));

        controller.abort(reason);

        await vi.waitFor(() =>
          expect(
            outcome,
            `provision ended with the reason, aborted during ${aborting.during}`,
          ).toBe(reason),
        );
        expect(
          goneAtSettle,
          `the emulator had exited when provision rejected, aborted during ${aborting.during}`,
        ).toBe(true);
        const callsAtReject = harness.runner.calls.length;
        for (const [index, call] of harness.runner.calls.entries()) {
          if (!call.args.includes("-avd")) continue;
          let exited = false;
          void harness.runner.handles[index]?.wait().then(() => {
            exited = true;
          });
          await vi.waitFor(() =>
            expect(exited, `the emulator exited, aborted during ${aborting.during}`).toBe(true),
          );
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(harness.runner.calls, aborting.during).toHaveLength(callsAtReject);
        expect(await harness.filesystem.exists(seedHome), aborting.during).toBe(false);
        expect(
          harness.database.prepare("SELECT 1 FROM android_source_data").all(),
          aborting.during,
        ).toEqual([]);
        harness.runner.run = () =>
          Promise.resolve({ code: 0, stderr: "", stdout: "List of devices attached\n" });
        await expect(
          portAllocatorFor(harness.runner, binaries.adb).allocate({}, new FakeTcpProbe([])),
          `the console port is free, aborted during ${aborting.during}`,
        ).resolves.toBe(5586);
      }
    });

    it("starts no command after an abort that lands as one command of the make starts or between two of them", async () => {
      const script = makingTheSeed();
      const steps = [
        "the emulator version",
        "avdmanager create",
        "adb devices",
        "the first emulator",
        "the first boot's boot_completed probe",
        "the first boot's bootanim probe",
        "the first boot's avd path probe",
        "the first boot's pm probe",
        "sync",
        "power-off",
        "the second emulator",
        "the second boot's boot_completed probe",
        "the second boot's bootanim probe",
        "the second boot's avd path probe",
        "the second boot's pm probe",
        "the snapshot save",
        "the snapshot list",
        "the shutdown's ownership probe",
      ];
      const reason = new Error("stop");
      const failing = { code: 1, stderr: "killed", stdout: "" };
      // why: a command that fails as the signal aborts reads as its own failure unless the make ends with the signal's reason.
      const listing = {
        ...processResult(binaries.avdmanager, ["list", "device"], ""),
        result: failing,
      };
      const cases: {
        readonly during: string;
        readonly emulator?: AndroidEmulatorLaunchOptions;
        readonly fails?: true;
        readonly helpNeverAnswers?: true;
        readonly hook?: (path: string) => boolean;
        readonly library?: true;
        readonly listSucceeds?: true;
        readonly spawn?: number;
      }[] = [
        ...steps.map((during, spawn) => ({ during, spawn })),
        { during: "the emulator version, which fails", fails: true, spawn: 0 },
        {
          during: "the device list a library profile's seed is made from, which fails",
          fails: true,
          library: true,
          spawn: 0,
        },
        {
          during: "the device list a library profile's seed is made from, which succeeds",
          library: true,
          listSucceeds: true,
          spawn: 0,
        },
        {
          during: "the cores written to config.ini, before the first boot",
          emulator: { audio: true, bootAnimation: true, cores: 2, gpu: "auto", headless: false },
          hook: (path) => path.endsWith("config.ini"),
        },
        {
          during: "the emulator's log file written, before its spawn",
          hook: (path) => path.endsWith(".log"),
        },
        {
          during: "the emulator's flag probe, which never answers",
          helpNeverAnswers: true,
        },
      ];

      for (const aborting of cases) {
        const controller = new AbortController();
        const filesystem = new WriteHookFilesystem(Number.MAX_SAFE_INTEGER);
        let callsAtAbort = -1;
        let helpRunsAtAbort = -1;
        // eslint-disable-next-line prefer-const -- why: the hooks name the harness that is built from them.
        let harness: Awaited<ReturnType<typeof seedHarness>>;
        const abort = (): void => {
          if (controller.signal.aborted) return;
          callsAtAbort = harness.runner.calls.length;
          helpRunsAtAbort = harness.runner.helpRuns;
          controller.abort(reason);
        };
        const expectations =
          aborting.library === true
            ? [
                aborting.listSucceeds === true
                  ? processResult(binaries.avdmanager, ["list", "device"], pixelDevices)
                  : listing,
                ...script,
              ]
            : script;
        harness = await seedHarness(
          expectations.map((expectation, index) =>
            index === aborting.spawn
              ? {
                  ...expectation,
                  ...(aborting.fails === true ? { result: failing } : {}),
                  onSpawn: abort,
                }
              : expectation,
          ),
          {
            ...(aborting.emulator === undefined ? {} : { emulator: aborting.emulator }),
            filesystem,
          },
        );
        if (aborting.library === true) {
          // why: the library's Pixel 9 needs Android 35; the read the profile's resolution made is kept until a file it keys changes, and a new image folder changes it, so the make reads the list again.
          await installedImage(filesystem, `${sdk}/system-images/android-35/google_apis/arm64-v8a`);
        }
        filesystem.onWrite = (path) => {
          if (aborting.hook?.(path) === true) abort();
        };
        if (aborting.helpNeverAnswers === true) {
          harness.runner.helpHangs = true;
          harness.runner.onHelp = abort;
        }
        let outcome: unknown = "pending";
        const spec =
          aborting.library === true
            ? { ...harness.spec, model: "Pixel 9", osVersion: "35" }
            : harness.spec;
        void harness.seeds.provision(spec, { signal: controller.signal }).then(
          () => (outcome = "resolved"),
          (error: unknown) => (outcome = error),
        );

        await vi.waitFor(() =>
          expect(
            outcome,
            `provision ended with the reason, aborted during ${aborting.during}`,
          ).toBe(reason),
        );
        await new Promise((resolve) => setImmediate(resolve));

        expect(
          harness.runner.calls.slice(callsAtAbort).map((call) => call.args.join(" ")),
          `commands started after the abort during ${aborting.during}`,
        ).toEqual([]);
        expect(
          harness.runner.helpRuns - helpRunsAtAbort,
          `emulator -help runs started after the abort during ${aborting.during}`,
        ).toBe(0);
      }
    });

    it("sends no emu kill when a caller aborts a make whose emulator ignored the power-off, as the ownership probe runs or just before it", async () => {
      const reason = new Error("stop");
      for (const landing of ["as the ownership probe runs", "just before the ownership probe"]) {
        const stage = seedStages();
        const clock = new FakeClock();
        const controller = new AbortController();
        const probing = landing === "as the ownership probe runs";
        const harness = await seedHarness(
          [
            stage.version,
            stage.create,
            stage.devices,
            ...bootingAt(seedHome, ["-no-snapshot-load"], true),
            stage.sync,
            stage.powerOff,
            probing ? { ...stage.probe, onSpawn: () => controller.abort(reason) } : stage.probe,
            stage.kill,
          ],
          { clock },
        );
        // why: the stuck emulator ignores `reboot -p`; only the 60 s deadline ends the wait.
        harness.runner.ignoresEmuKill = true;
        const outcome = harness.seeds
          .provision(harness.spec, { signal: controller.signal })
          .catch((error: unknown) => error);
        await vi.waitFor(() =>
          expect(harness.runner.calls.some((call) => call.args.includes("reboot"))).toBe(true),
        );

        clock.advance(60_000);
        if (!probing) controller.abort(reason);

        expect(await outcome, `provision ended with the reason, aborted ${landing}`).toBe(reason);
        expect(
          harness.runner.calls.filter((call) => call.args.includes("kill")),
          `emu kill commands, aborted ${landing}`,
        ).toEqual([]);
        expect(
          harness.runner.calls.filter((call) => call.args.includes("path")).length,
          `avd path probes (the first boot's two, and the power-off's when the abort comes as it runs), aborted ${landing}`,
        ).toBe(probing ? 3 : 2);
      }
    });

    it("starts no adb devices for a make aborted while another allocation holds the port lock, and frees the lock", async () => {
      const stage = seedStages();
      const reason = new Error("stop");
      const harness = await seedHarness([stage.version, stage.create]);
      const allocator = portAllocatorFor(harness.runner, binaries.adb);
      let finishOther!: () => void;
      const otherDevices = new Promise<ProcessResult>((resolve) => {
        finishOther = () => resolve({ code: 0, stderr: "", stdout: "List of devices attached\n" });
      });
      const run = harness.runner.run.bind(harness.runner);
      let other = true;
      harness.runner.run = (...call: Parameters<typeof run>) => {
        if (other && call[1][0] === "devices") {
          other = false;
          return otherDevices;
        }
        return run(...call);
      };
      const holder = allocator.allocate({}, new FakeTcpProbe([]));
      const controller = new AbortController();
      const outcome = harness.seeds
        .provision(harness.spec, { signal: controller.signal })
        .catch((error: unknown) => error);
      await vi.waitFor(() =>
        expect(harness.runner.calls.some((call) => call.args.includes("create"))).toBe(true),
      );
      await new Promise((resolve) => setImmediate(resolve));

      controller.abort(reason);
      finishOther();

      expect(await holder, "the other allocation took the first port").toBe(5586);
      expect(await outcome, "provision ended with the reason").toBe(reason);
      expect(
        harness.runner.calls.filter((call) => call.args[0] === "devices"),
        "adb devices commands the aborted make started",
      ).toEqual([]);
      harness.runner.run = () =>
        Promise.resolve({ code: 0, stderr: "", stdout: "List of devices attached\n" });
      await expect(
        allocator.allocate({}, new FakeTcpProbe([])),
        "the lock was released",
      ).resolves.toBe(5588);
    });

    it("sends no ownership probe when a caller aborts the shutdown it passed its signal to before it starts", async () => {
      const harness = await seedHarness([]);
      const controller = new AbortController();
      const reason = new Error("stop");
      controller.abort(reason);
      const callsBefore = harness.runner.calls.length;

      await expect(
        harness.emulator.shutdown(
          {
            avdName: "simlock",
            configHash: "",
            port: 5586,
            serial: "emulator-5586",
          },
          undefined,
          controller.signal,
        ),
      ).rejects.toBe(reason);
      expect(
        harness.runner.calls.slice(callsBefore),
        "commands started by an aborted shutdown",
      ).toEqual([]);
    });

    it("starts no adb devices when a caller aborts the shutdown it passed its signal to in the wait on a handle that ignores SIGKILL", async () => {
      const stage = seedStages();
      const clock = new FakeClock();
      const harness = await seedHarness([stage.probe, stage.kill], { clock });
      const controller = new AbortController();
      const reason = new Error("stop");
      const handle: ProcessHandle = {
        pid: 1,
        stderr: (async function* () {})(),
        stdout: (async function* () {})(),
        kill: () => undefined,
        unref: () => undefined,
        wait: () => new Promise<ProcessResult>(() => undefined),
      };
      const outcome = harness.emulator
        .shutdown(
          {
            avdHome: seedHome,
            avdName: "simlock",
            configHash: "",
            port: 5586,
            serial: "emulator-5586",
          },
          handle,
          controller.signal,
        )
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(clock.pendingTimerCount).toBeGreaterThan(0));

      controller.abort(reason);
      clock.advance(30_000);

      expect(await outcome, "shutdown ended with the reason").toBe(reason);
      expect(
        harness.runner.calls.filter((call) => call.args[0] === "devices"),
        "adb devices commands started after the abort",
      ).toEqual([]);
    });

    it("waits no further for a handle when a caller aborts the shutdown it passed its signal to as the adb devices after the grace runs", async () => {
      const stage = seedStages();
      const clock = new FakeClock();
      const controller = new AbortController();
      const reason = new Error("stop");
      const harness = await seedHarness(
        [
          stage.probe,
          stage.kill,
          {
            ...processResult(
              binaries.adb,
              ["devices"],
              "List of devices attached\nemulator-5586\tdevice\n",
            ),
            onSpawn: () => controller.abort(reason),
          },
        ],
        { clock },
      );
      const kill = vi.fn();
      const handle: ProcessHandle = {
        pid: 1,
        stderr: (async function* () {})(),
        stdout: (async function* () {})(),
        kill,
        unref: () => undefined,
        wait: () => new Promise<ProcessResult>(() => undefined),
      };
      let settled = false;
      const outcome = harness.emulator
        .shutdown(
          {
            avdHome: seedHome,
            avdName: "simlock",
            configHash: "",
            port: 5586,
            serial: "emulator-5586",
          },
          handle,
          controller.signal,
        )
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      // why: the fake clock only moves when told to, so each pass lets the next wait register and then ends it.
      await vi.waitFor(() => {
        clock.advance(30_000);
        expect(settled, "shutdown ended").toBe(true);
      });

      expect(await outcome, "shutdown ended with the reason").toBe(reason);
      expect(kill, "the handle was killed after the abort").not.toHaveBeenCalled();
    });

    it("rejects with the signal's reason, logs the warning and keeps the making row when the folder of an aborted make cannot be removed", async () => {
      const stage = seedStages();
      const warnings: string[] = [];
      const logger: Logger = new (class extends NoopLogger {
        override warn(message: string): void {
          warnings.push(message);
        }
      })();
      const harness = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          ...stage.firstBoot,
          stage.sync,
          stage.powerOff,
          ...stage.secondBoot,
          { ...stage.save, hangs: true },
        ],
        { filesystem: new BusySeedFilesystem(), logger },
      );
      const controller = new AbortController();
      const reason = new Error("stop");
      const outcome = harness.seeds
        .provision(harness.spec, { signal: controller.signal })
        .catch((error: unknown) => error);
      await vi.waitFor(() =>
        expect(harness.runner.calls.some((call) => call.args.includes("save"))).toBe(true),
      );

      controller.abort(reason);

      expect(await outcome).toBe(reason);
      expect(warnings).toEqual(["android folder was not removed after a failed operation"]);
      expect(harness.database.prepare("SELECT state FROM android_source_data").all()).toEqual([
        { state: "making" },
      ]);
    });

    it("keeps a make running for a caller with no signal, cancels it for callers that all have the aborted signal, and makes a new seed for a caller that comes after the abort", async () => {
      const stage = seedStages();
      const secondHome = join(sources, "seed_four");
      const reason = new Error("stop");
      const creations = (harness: Awaited<ReturnType<typeof seedHarness>>) =>
        harness.runner.calls.filter((call) => call.args[0] === "create").length;
      const hangsAtSync = [
        stage.version,
        stage.create,
        stage.devices,
        ...stage.firstBoot,
        { ...stage.sync, hangs: true },
      ];
      const reachedSync = (harness: Awaited<ReturnType<typeof seedHarness>>) =>
        vi.waitFor(() =>
          expect(harness.runner.calls.some((call) => call.args.includes("sync"))).toBe(true),
        );
      const settled = (promise: Promise<unknown>) =>
        promise.then(
          () => "resolved",
          (error: unknown) => error,
        );

      for (const waiter of ["provision", "ensureSeed"] as const) {
        const filesystem = new HeldMakeFilesystem(Number.MAX_SAFE_INTEGER);
        const harness = await seedHarness(
          [
            ...makingTheSeed(),
            // why: the waiting call finds the made seed and checks it is not stale.
            processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
          ],
          { filesystem },
        );
        const held = filesystem.holdMake();
        const controller = new AbortController();
        const maker = settled(harness.seeds.provision(harness.spec, { signal: controller.signal }));
        await held.started;
        const waiting =
          waiter === "provision"
            ? harness.seeds.provision(harness.spec)
            : harness.seeds.ensureSeed(harness.spec);
        await new Promise((resolve) => setImmediate(resolve));

        controller.abort(reason);
        held.release();

        await expect(waiting, waiter).resolves.toBeDefined();
        expect(await maker, waiter).toBe(reason);
        expect(creations(harness), waiter).toBe(1);
        expect(filesystem.copies, `${waiter}: only the waiting call copied`).toHaveLength(
          waiter === "provision" ? 1 : 0,
        );
      }

      const sameSignal = await seedHarness(hangsAtSync);
      const shared = new AbortController();
      const first = settled(sameSignal.seeds.provision(sameSignal.spec, { signal: shared.signal }));
      await reachedSync(sameSignal);
      const second = settled(
        sameSignal.seeds.provision(sameSignal.spec, { signal: shared.signal }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      shared.abort(reason);
      expect([await first, await second], "both calls with the aborted signal").toEqual([
        reason,
        reason,
      ]);
      expect(creations(sameSignal), "one make only").toBe(1);

      const later = await seedHarness([...hangsAtSync, ...makingTheSeed(secondHome)], {
        ids: ["one", "two", "three", "four", "five"],
      });
      await writeSeedFiles(later.filesystem, secondHome);
      const aborted = new AbortController();
      const cancelled = settled(later.seeds.provision(later.spec, { signal: aborted.signal }));
      await reachedSync(later);
      aborted.abort(reason);
      const arriving = later.seeds.provision(later.spec);
      expect(await cancelled).toBe(reason);
      await expect(arriving, "a call with no signal after the abort").resolves.toBeDefined();
      expect(creations(later), "the later call made its own seed").toBe(2);

      const stageAtSecond = seedStages(secondHome);
      const hangsAtSecondHome = [
        stageAtSecond.version,
        stageAtSecond.create,
        stageAtSecond.devices,
        ...stageAtSecond.firstBoot,
        { ...stageAtSecond.sync, hangs: true },
      ];
      const afterFinished = await seedHarness(
        [
          stage.version,
          { ...stage.create, result: { code: 1, stderr: "no such package", stdout: "" } },
          ...hangsAtSecondHome,
        ],
        { ids: ["one", "two", "three", "four", "five"] },
      );
      await writeSeedFiles(afterFinished.filesystem, secondHome);
      await expect(
        afterFinished.seeds.provision(afterFinished.spec),
        "a call with no signal that has finished",
      ).rejects.toThrow("no such package");
      const abortedLater = new AbortController();
      let laterOutcome: unknown = "pending";
      void settled(
        afterFinished.seeds.provision(afterFinished.spec, { signal: abortedLater.signal }),
      ).then((outcome) => (laterOutcome = outcome));
      await reachedSync(afterFinished);
      abortedLater.abort(reason);
      await vi.waitFor(() =>
        expect(laterOutcome, "an aborted call after a call with no signal finished").toBe(reason),
      );
    });

    it("rejects with the signal's reason and makes and copies nothing when the signal is aborted before a make of its own runs", async () => {
      const reason = new Error("stop");
      const staleCheck = processResult(
        binaries.emulator,
        ["-version"],
        "Android emulator version 36.1.9",
      );
      const before = await seedHarness([]);
      const early = new AbortController();
      early.abort(reason);
      const callsBefore = before.runner.calls.length;

      await expect(
        before.seeds.provision(before.spec, { signal: early.signal }),
        "aborted before the call",
      ).rejects.toBe(reason);
      expect(before.runner.calls, "aborted before the call").toHaveLength(callsBefore);

      const filesystem = new HeldMakeFilesystem(Number.MAX_SAFE_INTEGER);
      const waiting = await seedHarness([...makingTheSeed(), staleCheck], { filesystem });
      const held = filesystem.holdMake();
      const making = waiting.seeds.provision(waiting.spec);
      await held.started;
      const controller = new AbortController();
      const aborted = waiting.seeds
        .provision(waiting.spec, { signal: controller.signal })
        .catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));

      controller.abort(reason);
      held.release();

      await expect(making, "the make of the other call").resolves.toBeDefined();
      expect(await aborted, "aborted while it waits for the lock").toBe(reason);
      expect(filesystem.copies, "only the other call copied").toHaveLength(1);
      expect(
        waiting.runner.calls.filter((call) => call.args.includes("-version")),
        "the aborted call, which had the lock only after the abort, judged no seed stale",
      ).toHaveLength(1);
    });

    it("returns the device when a caller aborts after the copy of the finished seed began", async () => {
      const filesystem = new CopyRecordingFilesystem(Number.MAX_SAFE_INTEGER);
      const harness = await seedHarness(makingTheSeed(), { filesystem });
      const held = filesystem.holdCopies();
      const controller = new AbortController();
      const provisioning = harness.seeds.provision(harness.spec, { signal: controller.signal });
      await held.started;

      controller.abort(new Error("stop"));
      held.release();

      await expect(provisioning).resolves.toMatchObject({ driverData: { avdName: "simlock" } });
      expect(filesystem.copies).toHaveLength(1);
    });

    it("waits for the seed's emulator to exit after killing it before removing the folder of a failed make (#1765)", async () => {
      const stage = seedStages();
      const filesystem = new RecordingRemovalFilesystem();
      const harness = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          ...stage.firstBoot,
          stage.sync,
          stage.powerOff,
          ...bootingAt(seedHome, ["-no-snapshot-load"], true),
          { ...stage.save, result: { code: 1, stderr: "emulator gone", stdout: "" } },
        ],
        { filesystem },
      );
      let released!: () => void;
      const exitHeld = new Promise<void>((resolve) => {
        released = resolve;
      });
      let boots = 0;
      let killed = false;
      const spawn = harness.runner.spawn.bind(harness.runner);
      harness.runner.spawn = (...call: Parameters<typeof spawn>) => {
        const handle = spawn(...call);
        if (!call[1].includes("-avd") || ++boots !== 2) return handle;
        // why: a real emulator's exit lags its SIGKILL (the qemu child holds the disks); this one exits only when the test lets it.
        return {
          kill: (signal) => {
            killed = true;
            handle.kill(signal);
          },
          pid: handle.pid,
          stderr: handle.stderr,
          stdout: handle.stdout,
          unref: () => handle.unref(),
          wait: () => exitHeld.then(() => handle.wait()),
        };
      };

      const provisioning = harness.seeds.provision(harness.spec);
      const outcome = expect(provisioning).rejects.toThrow("was not saved");
      await vi.waitFor(() => expect(killed, "the seed's emulator was killed").toBe(true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(filesystem.removed, "the folder is not removed while the emulator runs").toEqual([]);

      released();
      await outcome;
      expect(filesystem.removed).toEqual([seedHome]);
    });

    it("throws the make's own error, not the removal's, when a failed seed's folder cannot be removed (#1700)", async () => {
      const stage = seedStages();
      const warnings: { message: string; detail: unknown }[] = [];
      const logger: Logger = new (class extends NoopLogger {
        override warn(message: string, detail?: Record<string, unknown>): void {
          warnings.push({ message, detail });
        }
      })();
      const harness = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          ...stage.firstBoot,
          stage.sync,
          stage.powerOff,
          ...bootingAt(seedHome, ["-no-snapshot-load"], true),
          { ...stage.save, result: { code: 1, stderr: "emulator gone", stdout: "" } },
        ],
        { filesystem: new BusySeedFilesystem(), logger },
      );

      await expect(harness.seeds.provision(harness.spec)).rejects.toThrow(
        "Android seed seed_two: boot snapshot simlock_boot was not saved",
      );
      expect(warnings).toEqual([
        {
          message: "android folder was not removed after a failed operation",
          detail: expect.objectContaining({ folder: seedHome }),
        },
      ]);
      expect(
        harness.database.prepare("SELECT state FROM android_source_data").all(),
        "the row stays for the next sweep",
      ).toEqual([{ state: "making" }]);
    });

    it("names the seed and which of its two boots ran out of android.bootTimeoutMs when making a seed times out", async () => {
      const stage = seedStages();
      const serial = "emulator-5586";
      const neverReady = [
        bootingAt(seedHome, ["-no-snapshot-load"], true)[0],
        processResult(
          binaries.adb,
          ["-s", serial, "shell", "getprop", "sys.boot_completed"],
          "0\n",
        ),
      ] as ScriptedProcessExpectation[];
      const cases = [
        {
          boot: "first boot",
          expectations: [stage.version, stage.create, stage.devices, ...neverReady],
          probesBeforeHang: 1,
        },
        {
          boot: "second boot",
          expectations: [
            stage.version,
            stage.create,
            stage.devices,
            ...stage.firstBoot,
            stage.sync,
            stage.powerOff,
            ...neverReady,
          ],
          probesBeforeHang: 2,
        },
      ] as const;

      for (const failing of cases) {
        const clock = new FakeClock();
        const harness = await seedHarness(failing.expectations, { clock });
        const failure = harness.seeds.provision(harness.spec).catch((error: unknown) => error);
        await vi.waitFor(() =>
          expect(
            harness.runner.calls.filter((call) => call.args.includes("sys.boot_completed")),
          ).toHaveLength(failing.probesBeforeHang),
        );
        clock.advance(300_000);

        const error = (await failure) as Error;
        expect(error.name, failing.boot).toBe("BootTimeoutError");
        expect(error.message, failing.boot).toContain("seed_two");
        expect(error.message, failing.boot).toContain(failing.boot);
      }
    });

    it("removes the device's folder and throws when copying the seed fails", async () => {
      const harness = await seedHarness(makingTheSeed(), {
        filesystem: new CopyFailureFilesystem("cp: no space left on device"),
      });

      await expect(harness.seeds.provision(harness.spec)).rejects.toThrow(
        "copying Android seed seed_two to simlock_one failed: cp: no space left on device",
      );

      expect(await harness.filesystem.exists(copyHome)).toBe(false);
      expect(await harness.filesystem.exists(seedHome)).toBe(true);
    });

    it("refuses a copy of the seed that does not fit in the device root's free space before copying, and copies one that fits exactly", async () => {
      const seedBytes = 4_112;
      const provisionWith = async (freeBytes: number, failFirstCopies = 0) => {
        const filesystem = new CopyRecordingFilesystem(freeBytes, failFirstCopies);
        const harness = await seedHarness(
          [
            ...makingTheSeed(),
            processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
            processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
            processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
          ],
          { filesystem },
        );
        await filesystem.mkdirp(`${seedHome}/simlock.avd/snapshots/simlock_boot`);
        await filesystem.writeFileAtomic(
          `${seedHome}/simlock.avd/snapshots/simlock_boot/ram.bin`,
          "x".repeat(4_096),
        );
        return { filesystem, harness, provision: harness.seeds.provision(harness.spec) };
      };

      const fits = await provisionWith(seedBytes);
      await expect(fits.provision).resolves.toMatchObject({ deviceId: "simlock_one" });
      expect(fits.filesystem.copies).toEqual([join(copyHome, "simlock.avd")]);
      // why: a finished copy gives its reservation back, so the next copy of the same size is not refused for it.
      await expect(fits.harness.seeds.provision(fits.harness.spec)).resolves.toMatchObject({
        deviceId: "simlock_three",
      });
      expect(fits.filesystem.copies).toHaveLength(2);
      // why: only the device root's volume is short in this filesystem, so the reservation is shown to be on it.
      expect(new Set(fits.filesystem.volumesAsked)).toEqual(new Set([avdDirectory]));

      // why: two copies at once with room for one: the second is refused while the first runs, and goes through once it ends.
      const crowded = await provisionWith(seedBytes);
      await crowded.provision;
      const held = crowded.filesystem.holdCopies();
      const running = crowded.harness.seeds.provision(crowded.harness.spec);
      await held.started;
      let secondRefusal: unknown;
      const second = crowded.harness.seeds
        .provision(crowded.harness.spec)
        .catch((error: unknown) => {
          secondRefusal = error;
        });
      await vi.waitFor(() =>
        expect(secondRefusal !== undefined || crowded.filesystem.copies.length > 2).toBe(true),
      );
      expect(
        secondRefusal,
        "the second copy was refused while the first held the room",
      ).toMatchObject({
        name: "InsufficientDiskSpaceError",
      });
      held.release();
      await second;
      await expect(running).resolves.toMatchObject({ deviceId: expect.any(String) });

      // why: a copy that fails gives its reservation back, so the next copy is not refused for it.
      const interrupted = await provisionWith(seedBytes, 1);
      await expect(interrupted.provision).rejects.toThrow("cp: interrupted");
      await expect(
        interrupted.harness.seeds.provision(interrupted.harness.spec),
      ).resolves.toMatchObject({ deviceId: expect.any(String) });

      const short = await provisionWith(seedBytes - 1);
      const refusal = await short.provision.catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        availableBytes: seedBytes - 1,
        name: "InsufficientDiskSpaceError",
        platform: "android",
        requiredBytes: seedBytes,
      });
      expect((refusal as Error).message).toContain("to copy an Android seed:");
      expect(short.filesystem.copies).toEqual([]);
      expect(await short.filesystem.exists(copyHome)).toBe(false);
    });

    it("provisions a kind with a ready seed while another kind's seed is being made, and leaves that kind's making row and folder alone", async () => {
      const makingHome = join(sources, "seed_device-4");
      const harness = await seedHarness([
        ...makingTheSeed(),
        processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
        // why: the other kind's make never gets past its first boot: its emulator never says it booted.
        ...makingASeedFrom(makingHome).slice(0, 3),
        {
          hangs: true,
          match: {
            args: ["-avd", "simlock", ...seedEmulatorLine, "-no-snapshot-load"],
            command: binaries.emulator,
          },
        },
        {
          hangs: true,
          match: {
            args: ["-s", "emulator-5586", "shell", "getprop", "sys.boot_completed"],
            command: binaries.adb,
          },
        },
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
      ]);
      await harness.seeds.provision(harness.spec);
      await installedImage(
        harness.filesystem,
        `${sdk}/system-images/android-34/google_apis_playstore/arm64-v8a`,
      );
      await writeSeedFiles(harness.filesystem, makingHome);
      const otherKind = await harness.catalog.resolveSpec({
        imageTag: "google_apis_playstore",
        model: "Pixel 5",
        osVersion: "34",
        platform: "android",
      });
      void harness.seeds.provision(otherKind).catch(() => undefined);
      await vi.waitFor(() => expect(bootProbes(harness.runner)).toBeGreaterThan(2));

      let settled = false;
      const provisioning = harness.seeds.provision(harness.spec).finally(() => {
        settled = true;
      });
      await vi.waitFor(() =>
        expect(settled, "the kind with a ready seed waited for the other kind's make").toBe(true),
      );
      const second = await provisioning;

      expect(second.driverData).toMatchObject({ avdHome: expect.stringContaining("simlock_") });
      expect(
        harness.database.prepare("SELECT state FROM android_source_data ORDER BY state").all(),
      ).toEqual([{ state: "making" }, { state: "ready" }]);
      expect(await harness.filesystem.exists(makingHome)).toBe(true);

      // why: after a restart that row is another process's leftover, which only its own kind's make or a listing sweeps.
      const restarted = await reopened(harness, [
        processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
      ]);
      await restarted.seeds.provision(
        await restarted.catalog.resolveSpec({
          model: "Pixel 5",
          osVersion: "34",
          platform: "android",
        }),
      );
      expect(
        harness.database.prepare("SELECT state FROM android_source_data ORDER BY state").all(),
      ).toEqual([{ state: "making" }, { state: "ready" }]);
      expect(await harness.filesystem.exists(makingHome)).toBe(true);
    });

    it("lists each ready seed with its size, reports a sources folder no row names as an orphan, and destroys a source by id after stopping its emulator by path", async () => {
      const serial = "emulator-5586";
      const orphanHome = join(sources, "seed_orphan");
      const harness = await seedHarness([
        ...makingTheSeed(),
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
        processResult(binaries.adb, ["devices"], "List of devices attached\n"),
        processResult(binaries.adb, ["devices"], `List of devices attached\n${serial}\tdevice\n`),
        seedStages().probe,
        seedStages().kill,
        processResult(binaries.adb, ["devices"], "List of devices attached\n"),
      ]);
      await harness.seeds.provision(harness.spec);
      await writeSeedFiles(harness.filesystem, orphanHome);

      await expect(harness.seeds.listSources()).resolves.toEqual([
        {
          id: "seed_two",
          imageTag: "google_apis",
          kind: "seed",
          leases: 1,
          model: "Pixel 5",
          osVersion: "34",
          settled: false,
          sizeBytes: 16,
        },
        { id: "seed_orphan", kind: "seed", model: "unknown", orphan: true, osVersion: "unknown" },
      ]);
      expect(await harness.filesystem.exists(orphanHome)).toBe(true);

      const callsBefore = harness.runner.calls.length;
      await harness.seeds.destroySource("seed_orphan");
      await harness.seeds.destroySource("seed_two");

      expect(await harness.filesystem.exists(join(sources, "seed_two"))).toBe(false);
      expect(await harness.filesystem.exists(orphanHome)).toBe(false);
      expect(
        harness.runner.calls
          .slice(callsBefore)
          .filter((call) => call.args.includes("kill"))
          .map((call) => call.args),
        "the running emulator of the source is found by its path and stopped before its folder goes",
      ).toEqual([["-s", serial, "emu", "kill"]]);
      await expect(harness.seeds.destroySource("seed_two")).rejects.toThrow(
        "Android keeps no source seed_two",
      );
    });

    it("lists no size for a seed whose size cannot be counted", async () => {
      const filesystem = new SizeFailureFilesystem();
      const harness = await seedHarness(
        [
          ...makingTheSeed(),
          processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
        ],
        { filesystem },
      );
      await harness.seeds.provision(harness.spec);

      const [seed] = await harness.seeds.listSources();

      expect(seed).toMatchObject({ id: "seed_two" });
      expect(seed).not.toHaveProperty("sizeBytes");
    });

    it("sweeps a making row an earlier process left, stopping its emulator by path, and one this process has been making past the larger of 900 s and twice android.bootTimeoutMs plus 600 s, and leaves any other this process is making", async () => {
      const serial = "emulator-5586";
      const clock = new FakeClock();
      const stage = seedStages();
      const harness = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          stage.firstBoot[0] as ScriptedProcessExpectation,
          processResult(
            binaries.adb,
            ["-s", serial, "shell", "getprop", "sys.boot_completed"],
            "0\n",
          ),
        ],
        { clock },
      );
      const making = harness.seeds.provision(harness.spec);
      const failed = expect(making).rejects.toThrow("did not finish within 300000 ms");
      await vi.waitFor(() =>
        expect(harness.runner.calls.some((call) => call.args.includes("sys.boot_completed"))).toBe(
          true,
        ),
      );

      await expect(harness.seeds.listSources()).resolves.toEqual([]);
      expect(await harness.filesystem.exists(seedHome)).toBe(true);

      const restarted = await reopened(harness, [
        processResult(binaries.adb, ["devices"], `List of devices attached\n${serial}\tdevice\n`),
        stage.probe,
        stage.kill,
        processResult(binaries.adb, ["devices"], "List of devices attached\n"),
      ]);
      await expect(restarted.seeds.listSources()).resolves.toEqual([]);
      expect(await harness.filesystem.exists(seedHome)).toBe(false);
      const restartedArgs = restarted.runner.calls.map((call) => call.args.join(" "));
      expect(restartedArgs.some((args) => args.endsWith(`-s ${serial} emu avd path`))).toBe(true);
      expect(restartedArgs.some((args) => args.endsWith(`-s ${serial} emu kill`))).toBe(true);
      clock.advance(300_000);
      await failed;

      const slowClock = new FakeClock();
      const slow = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          stage.firstBoot[0] as ScriptedProcessExpectation,
          processResult(
            binaries.adb,
            ["-s", serial, "shell", "getprop", "sys.boot_completed"],
            "0\n",
          ),
          processResult(binaries.adb, ["devices"], "List of devices attached\n"),
        ],
        { bootTimeoutMs: 600_000, clock: slowClock },
      );
      const slowMaking = slow.seeds.provision(slow.spec);
      const slowFailed = expect(slowMaking).rejects.toThrow();
      await vi.waitFor(() =>
        expect(slow.runner.calls.some((call) => call.args.includes("sys.boot_completed"))).toBe(
          true,
        ),
      );
      const ageTo = (ageMs: number) =>
        slow.database
          .prepare("UPDATE android_source_data SET created_at = ?")
          .run(slowClock.now() - ageMs);

      ageTo(1_000_000);
      await slow.seeds.listSources();
      expect(await slow.filesystem.exists(seedHome)).toBe(true);

      ageTo(1_800_000);
      await slow.seeds.listSources();
      expect(await slow.filesystem.exists(seedHome)).toBe(true);

      ageTo(1_800_001);
      await slow.seeds.listSources();
      expect(await slow.filesystem.exists(seedHome)).toBe(false);
      slowClock.advance(600_000);
      await slowFailed;

      const quickClock = new FakeClock();
      const quick = await seedHarness(
        [
          stage.version,
          stage.create,
          stage.devices,
          stage.firstBoot[0] as ScriptedProcessExpectation,
          processResult(
            binaries.adb,
            ["-s", serial, "shell", "getprop", "sys.boot_completed"],
            "0\n",
          ),
          processResult(binaries.adb, ["devices"], "List of devices attached\n"),
        ],
        { bootTimeoutMs: 60_000, clock: quickClock },
      );
      const quickMaking = quick.seeds.provision(quick.spec);
      const quickFailed = expect(quickMaking).rejects.toThrow();
      await vi.waitFor(() =>
        expect(quick.runner.calls.some((call) => call.args.includes("sys.boot_completed"))).toBe(
          true,
        ),
      );
      const quickAgeTo = (ageMs: number) =>
        quick.database
          .prepare("UPDATE android_source_data SET created_at = ?")
          .run(quickClock.now() - ageMs);

      // why: twice 60 s plus 600 s is 720 s, under the 900 s floor, which then decides.
      quickAgeTo(900_000);
      await quick.seeds.listSources();
      expect(await quick.filesystem.exists(seedHome)).toBe(true);

      quickAgeTo(900_001);
      await quick.seeds.listSources();
      expect(await quick.filesystem.exists(seedHome)).toBe(false);
      quickClock.advance(60_000);
      await quickFailed;
    });
  });
});
