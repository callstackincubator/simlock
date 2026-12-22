import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { SAVE_MARKER } from "../src/drivers/android/testing.js";
import { IOS } from "./helpers/agent-device-targets.js";
import { ANDROID_SDK } from "./helpers/test-android-sdk.js";
import { withDaemon } from "./helpers/index.js";
import type { TestEnv } from "./helpers/env.js";
import { iosDeviceSet, setDevices, sweepStaleDeviceSets } from "./helpers/ios-device-set.js";
import { DEVICE_READY_MS } from "./helpers/wait.js";

interface ListedBaseline {
  readonly name: string;
  readonly version: number;
  readonly sizeBytes?: number;
}

async function baselines(env: TestEnv): Promise<readonly ListedBaseline[]> {
  const listed = await env.cli(["baseline", "list", "--json"]);
  expect(listed.code, `baseline list failed: ${listed.stderr}`).toBe(0);
  return (listed.json as { baselines: ListedBaseline[] }).baselines;
}

async function expectLeaseEnded(env: TestEnv, leaseId: string): Promise<void> {
  const leases = await env.cli(["list", "--leases"]);
  expect(leases.code, `list failed: ${leases.stderr}`).toBe(0);
  expect((leases.json as { id: string }[]).map((lease) => lease.id)).not.toContain(leaseId);
}

/** why: an app every Android system image carries and nothing in this flow opens. */
const SAVED_DISABLED_APP = "com.android.dreams.basic";

// why: this lane needs the real simctl toolchain, hence darwin-only; it never installs a runtime.
describe.skipIf(process.platform !== "darwin")(
  "baseline save (real simctl)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "saves a leased iPhone as baseline version 1 with a size above 0, ends the lease, lists the source only in the sources set, keeps the file written into the device's data folder, and launches the installed app from its own folder on a copy",
      { timeout: 900_000 },
      async () => {
        await sweepStaleDeviceSets();
        const env = await withDaemon({ driver: "real" });
        const lease = await env.cli(
          ["lease", "--platform", "ios", "--agent-id", "baseline-ios", "--detach"],
          { timeout: DEVICE_READY_MS },
        );
        expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
        const grant = lease.json as {
          device: { driverDeviceId: string };
          environment: Record<string, string>;
          lease: { id: string };
        };
        const deviceSet = grant.environment.SIMLOCK_IOS_DEVICE_SET as string;
        const udid = grant.device.driverDeviceId;
        // why: CoreSimulator empties `data/tmp` when a simulator shuts down, so the marker sits in `data/Documents`, which a shutdown keeps.
        const marker = join(deviceSet, udid, "data", "Documents", "simlock-baseline.txt");
        await mkdir(join(deviceSet, udid, "data", "Documents"), { recursive: true });
        await writeFile(marker, "prepared");

        // why: the app is installed and run before the save, so the copy has an installed app whose path the saved LaunchServices database names.
        const installed = await env.cli(["simctl", "install", udid, IOS.app]);
        expect(installed.code, `install failed: ${installed.stderr}`).toBe(0);
        const started = await env.cli(["simctl", "launch", udid, IOS.bundleId]);
        expect(started.code, `launch before the save failed: ${started.stderr}`).toBe(0);

        const saved = await env.cli(["baseline", "save", "slow-ios", "--lease", grant.lease.id], {
          timeout: 600_000,
        });
        expect(saved.code, `baseline save failed: ${saved.stderr}`).toBe(0);

        await expectLeaseEnded(env, grant.lease.id);
        const [listed] = await baselines(env);
        expect(listed).toMatchObject({ name: "slow-ios", version: 1 });
        expect(listed?.sizeBytes ?? 0).toBeGreaterThan(0);

        // why: the sources set sits beside the device set under a custom root, or under `ios-sources` for the default set.
        const sourcesSets = [join(deviceSet, "sources"), join(env.home, "devices", "ios-sources")];
        const sourcesSet = sourcesSets.find((candidate) => existsSync(candidate));
        expect(sourcesSet, "no sources set exists after a save").toBeDefined();
        // why: the sources set also holds the seed the next device is copied from; the baseline's clone is the one named `simlock-baseline-<id>`.
        const inSources = (await setDevices(sourcesSet as string)).filter((device) =>
          device.name.startsWith("simlock-baseline-"),
        );
        expect(inSources).toHaveLength(1);
        const source = inSources[0];
        const inDeviceSet = await setDevices(iosDeviceSet(env.home));
        expect(inDeviceSet.map((device) => device.udid)).not.toContain(source?.udid);
        const simctlList = await env.cli(["simctl", "list", "devices"]);
        expect(simctlList.stdout).not.toContain(source?.udid ?? "no source");
        expect(
          await readdir(join(sourcesSet as string, source?.udid ?? "", "data", "Documents")),
        ).toContain("simlock-baseline.txt");

        // why: a lease naming the baseline starts from a copy that holds the saved file, and the copy's own changes are gone for the next one.
        const copyDirectory = async (): Promise<{
          leaseId: string;
          directory: string;
          udid: string;
        }> => {
          const copy = await env.cli(
            [
              "lease",
              "--platform",
              "ios",
              "--baseline",
              "slow-ios",
              "--agent-id",
              "baseline-ios",
              "--detach",
            ],
            { timeout: DEVICE_READY_MS },
          );
          expect(copy.code, `lease naming the baseline failed: ${copy.stderr}`).toBe(0);
          const copied = copy.json as {
            device: {
              driverDeviceId: string;
              spec: { baseline?: { name: string; version: number } };
            };
            environment: Record<string, string>;
            lease: { id: string };
          };
          expect(copied.device.spec.baseline).toEqual({ name: "slow-ios", version: 1 });
          return {
            directory: join(
              copied.environment.SIMLOCK_IOS_DEVICE_SET as string,
              copied.device.driverDeviceId,
              "data",
              "Documents",
            ),
            leaseId: copied.lease.id,
            udid: copied.device.driverDeviceId,
          };
        };
        const first = await copyDirectory();
        expect(await readdir(first.directory)).toContain("simlock-baseline.txt");
        // why: the copy must start the app from its own folder, not from the saved device's.
        const container = await env.cli([
          "simctl",
          "get_app_container",
          first.udid,
          IOS.bundleId,
          "app",
        ]);
        expect(container.code, `get_app_container failed: ${container.stderr}`).toBe(0);
        expect(container.stdout).toContain(`/${first.udid}/`);
        expect(container.stdout).not.toContain(`/${udid}/`);
        const copyStarted = await env.cli(["simctl", "launch", first.udid, IOS.bundleId]);
        expect(copyStarted.code, `launch on the copy failed: ${copyStarted.stderr}`).toBe(0);
        await writeFile(join(first.directory, "simlock-session.txt"), "left behind");
        const released = await env.cli(["release", first.leaseId]);
        expect(released.code, `release failed: ${released.stderr}`).toBe(0);
        const second = await copyDirectory();
        const files = await readdir(second.directory);
        expect(files).toContain("simlock-baseline.txt");
        expect(files).not.toContain("simlock-session.txt");
        // why: ADR 0104: the baseline's copies keep its app database, so the daemon never logs that the baseline's database is not kept.
        expect(await readFile(env.logPath, "utf8")).not.toMatch(
          /app database of source .* is not kept/,
        );
      },
    );
  },
);

describe.skipIf(ANDROID_SDK === undefined)(
  "baseline save (real emulator)",
  { tags: ["slow", "android"] },
  () => {
    it(
      "saves a leased emulator as baseline version 1 right after disabling an app and writing a setting, ends the lease, and keeps a simlock_boot snapshot in the source",
      { timeout: 900_000 },
      async () => {
        const env = await withDaemon({ driver: "real" });
        try {
          const lease = await env.cli(
            ["lease", "--platform", "android", "--agent-id", "baseline-android", "--detach"],
            { timeout: DEVICE_READY_MS },
          );
          expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
          const grant = lease.json as { device: { address: string }; lease: { id: string } };
          // why: a worker's `simlock adb` has no lease to aim at, so each call names the lease's serial.
          const adbOn = (address: string, ...args: string[]) =>
            env.cli(["adb", "-s", address, ...args]);
          // why: Android writes an app's enabled state up to 10 s after the change and a setting 0.2 s after it, so both are changed right before the save, the setting last (#2749, #2782).
          const disabled = await adbOn(
            grant.device.address,
            "shell",
            "pm",
            "disable-user",
            "--user",
            "0",
            SAVED_DISABLED_APP,
          );
          expect(disabled.code, `pm disable-user failed: ${disabled.stderr}`).toBe(0);
          const file = await adbOn(
            grant.device.address,
            "shell",
            "echo saved > /data/local/tmp/simlock-baseline.txt",
          );
          expect(file.code, `writing the file failed: ${file.stderr}`).toBe(0);
          const written = await adbOn(
            grant.device.address,
            "shell",
            "settings",
            "put",
            "global",
            "simlock_baseline",
            "1",
          );
          expect(written.code, `settings put failed: ${written.stderr}`).toBe(0);

          const saved = await env.cli(
            ["baseline", "save", "slow-android", "--lease", grant.lease.id],
            { timeout: 900_000 },
          );
          expect(saved.code, `baseline save failed: ${saved.stderr}`).toBe(0);

          // why: a save that gave up waiting for Android still succeeds and may keep the change by luck, so only its warning tells.
          expect(await readFile(env.logPath, "utf8")).not.toMatch(
            /did not report writing|could not wait for Android/,
          );

          await expectLeaseEnded(env, grant.lease.id);
          const [listed] = await baselines(env);
          expect(listed).toMatchObject({ name: "slow-android", version: 1 });
          const sources = join(env.home, "devices", "android", "sources");
          const folders = await readdir(sources);
          const snapshots = folders.map((folder) =>
            join(sources, folder, "simlock.avd", "snapshots", "simlock_boot"),
          );
          expect(
            snapshots.some((snapshot) => existsSync(snapshot)),
            "the source holds no snapshots/simlock_boot folder",
          ).toBe(true);

          // why: a lease naming the baseline starts from a copy that holds the saved setting and file, and the copy's own changes are gone for the next one.
          const copyLease = async (): Promise<{ address: string; id: string }> => {
            const copy = await env.cli(
              [
                "lease",
                "--platform",
                "android",
                "--baseline",
                "slow-android",
                "--agent-id",
                "baseline-android",
                "--detach",
              ],
              { timeout: DEVICE_READY_MS },
            );
            expect(copy.code, `lease naming the baseline failed: ${copy.stderr}`).toBe(0);
            const copied = copy.json as { device: { address: string }; lease: { id: string } };
            return { address: copied.device.address, id: copied.lease.id };
          };
          const setting = async (address: string): Promise<string> => {
            const read = await adbOn(
              address,
              "shell",
              "settings",
              "get",
              "global",
              "simlock_baseline",
            );
            return read.stdout.trim();
          };
          const disabledApps = async (address: string): Promise<string[]> => {
            const read = await adbOn(address, "shell", "pm", "list", "packages", "-d");
            return read.stdout.split(/\r?\n/).map((line) => line.trim());
          };
          // why: the save changes a marker setting of its own to see Android write the file; a copy must not hold it.
          const marker = async (address: string): Promise<string> => {
            const read = await adbOn(address, "shell", "settings", "get", "global", SAVE_MARKER);
            return read.stdout.trim();
          };
          // why: a missing file prints nothing to stdout, so the read answers an empty string for it.
          const fileText = async (address: string, name: string): Promise<string> => {
            const read = await adbOn(address, "shell", `cat /data/local/tmp/${name} 2>/dev/null`);
            return read.stdout.trim();
          };
          const copyId = await copyLease();
          expect(await setting(copyId.address)).toBe("1");
          expect(await disabledApps(copyId.address)).toContain(`package:${SAVED_DISABLED_APP}`);
          expect(await marker(copyId.address)).toBe("null");
          expect(await fileText(copyId.address, "simlock-baseline.txt")).toBe("saved");
          const changed = await adbOn(
            copyId.address,
            "shell",
            "settings",
            "put",
            "global",
            "simlock_baseline",
            "2",
          );
          expect(changed.code, `settings put failed: ${changed.stderr}`).toBe(0);
          const left = await adbOn(
            copyId.address,
            "shell",
            "echo left > /data/local/tmp/simlock-session.txt",
          );
          expect(left.code, `writing the file failed: ${left.stderr}`).toBe(0);
          const released = await env.cli(["release", copyId.id]);
          expect(released.code, `release failed: ${released.stderr}`).toBe(0);
          const second = await copyLease();
          expect(await setting(second.address)).toBe("1");
          expect(await fileText(second.address, "simlock-baseline.txt")).toBe("saved");
          expect(await fileText(second.address, "simlock-session.txt")).toBe("");
        } finally {
          // why: teardown removes the home but kills no emulator, so one left running would join the next test's adb server.
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 120_000 })
            .catch(() => undefined);
        }
      },
    );
  },
);
