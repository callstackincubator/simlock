import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  DEVICE_READY_MS,
  SCREEN_TAGS as TAG,
  deviceStreamUrl,
  expectClipboardIsolated,
  readScreenFrames as readFrames,
  assertDeviceHubReadable,
  selectedInDeviceHub,
  waitFor,
  withDaemon,
  withHttpDaemon,
  writeClipboard,
} from "./helpers/index.js";

const execFileAsync = promisify(execFile);

const FRAME_BOUND = 120_000;

/** why: a warm lease with a label shows the label as its simulator's name (#2079). */
const WARM_LABEL = "clipboard-warm-label";

async function frontmostApp(): Promise<string> {
  const { stdout } = await execFileAsync("osascript", [
    "-l",
    "JavaScript",
    "-e",
    "ObjC.import('AppKit'); $.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier.js",
  ]);
  return stdout.trim();
}

describe.skipIf(process.platform !== "darwin")(
  "iOS simulator window (real DeviceHub)",
  { tags: ["slow", "ios"] },
  () => {
    it.each(["cold", "warm"] as const)(
      "isolates clipboard in both directions for a %s lease and after recovery, and deletes only its DeviceHub preference",
      { timeout: 1_200_000 },
      async (path) => {
        const version = await execFileAsync("xcodebuild", ["-version"]);
        expect(version.stdout).toMatch(/^Xcode 27\.2(?:\s|$)/);
        const previousClipboard = (await execFileAsync("pbpaste")).stdout;
        const sentinel = randomUUID().toUpperCase();
        // why: cfprefsd owns DeviceHub's preferences and rewrites the file over a direct edit, so
        // the test reads and edits an export of the domain and imports a change back.
        const staged = join(tmpdir(), `devicehub-${randomUUID()}.plist`);
        const buddy = async (command: string) => {
          await execFileAsync("defaults", ["export", "com.apple.dt.Devices", staged]);
          const result = await execFileAsync("/usr/libexec/PlistBuddy", ["-c", command, staged]);
          if (!command.startsWith("Print")) {
            await execFileAsync("defaults", ["import", "com.apple.dt.Devices", staged]);
          }
          return result;
        };
        const env = await withDaemon({
          configOverrides: {
            drivers: { ios: { deviceSet: "default" } },
            health: { probeIntervalMs: 2_000, recoveryBackoffMs: 1_000, stableObservations: 1 },
            ios: { simulator: { headless: false } },
            warmPool:
              path === "warm"
                ? { enabled: true, targets: [{ count: 1, model: "iPhone 16", platform: "ios" }] }
                : { enabled: false },
          },
          driver: "real",
        });
        let udid = "";
        try {
          let warmId = "";
          if (path === "warm") {
            await waitFor(
              async () => {
                const listed = await env.cli(["list", "--devices"]);
                warmId =
                  ((listed.json ?? []) as { id: string; state: string }[]).find(
                    (device) => device.state === "ready",
                  )?.id ?? "";
                return warmId !== "";
              },
              { interval: 2_000, label: "warm iOS simulator ready", timeout: DEVICE_READY_MS },
            );
          }
          const lease = await env.cli(
            [
              "lease",
              "--platform",
              "ios",
              "--device",
              "iPhone 16",
              "--agent-id",
              `clipboard-${path}`,
              ...(path === "warm" ? ["--label", WARM_LABEL] : []),
              "--detach",
            ],
            { timeout: DEVICE_READY_MS },
          );
          expect(lease.code, lease.stderr).toBe(0);
          const grant = lease.json as {
            device: { id: string; driverDeviceId: string };
            lease: { id: string };
          };
          udid = grant.device.driverDeviceId;
          if (path === "warm") {
            expect(grant.device.id).toBe(warmId);
            const granted = await env.expectEvents(["lease.granted"], { since: "1h" });
            expect(
              granted.find(
                (entry) => (entry.payload as { leaseId?: string }).leaseId === grant.lease.id,
              )?.payload,
              "a warm simulator is granted with no restart",
            ).toMatchObject({ source: "warm" });
            const listed = JSON.parse(
              (await execFileAsync("xcrun", ["simctl", "list", "devices", "-j"])).stdout,
            ) as { devices: Record<string, { name: string; udid: string }[]> };
            expect(
              Object.values(listed.devices)
                .flat()
                .find((device) => device.udid === udid)?.name,
              "the label is the simulator's name",
            ).toBe(WARM_LABEL);
          }
          await assertDeviceHubReadable();
          // why: a warm pool refills after the grant, and the refill's boot selects its own simulator.
          await waitFor(
            async () => {
              const selected = await selectedInDeviceHub();
              return path === "warm" ? selected !== "" : selected === udid;
            },
            { interval: 1_000, label: "DeviceHub selected simulator", timeout: 30_000 },
          );
          expect(
            (await buddy(`Print :DevicePreferences:${udid}:pasteboardSyncEnabled`)).stdout.trim(),
          ).toBe("false");
          await buddy(`Add :DevicePreferences:${sentinel} dict`);
          await buddy(`Add :DevicePreferences:${sentinel}:pasteboardSyncEnabled bool true`);
          await expectClipboardIsolated(udid);
          await execFileAsync("xcrun", ["simctl", "shutdown", udid]);
          await env.expectEvents(["device.crash-detected", "device.recovered"], {
            since: "1h",
            timeout: 180_000,
          });
          await expectClipboardIsolated(udid);
          const released = await env.cli(["release", grant.lease.id]);
          expect(released.code, released.stderr).toBe(0);
          await waitFor(
            async () => {
              try {
                await buddy(`Print :DevicePreferences:${udid}`);
                return false;
              } catch {
                return true;
              }
            },
            { interval: 1_000, label: "deleted simulator preference removed", timeout: 180_000 },
          );
          const devices = await execFileAsync("xcrun", ["simctl", "list", "devices", "-j"]);
          expect(devices.stdout).not.toContain(udid);
          expect(
            (
              await buddy(`Print :DevicePreferences:${sentinel}:pasteboardSyncEnabled`)
            ).stdout.trim(),
          ).toBe("true");
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
          await buddy(`Delete :DevicePreferences:${sentinel}`).catch(() => undefined);
          await writeClipboard("pbcopy", [], previousClipboard);
          await execFileAsync("osascript", [
            "-e",
            `tell application id "com.apple.dt.Devices" to quit`,
          ]).catch(() => undefined);
        }
      },
    );
    it(
      "a leased simulator on a worker with ios.simulator.headless false shows in DeviceHub's main window within 30 s, the front app stays in front, and its screen streams frames with the window up",
      { timeout: 600_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            drivers: { ios: { deviceSet: "default" } },
            http: { enabled: true, host: "127.0.0.1", port: httpPort },
            ios: { simulator: { headless: false } },
            capabilities: {
              stream: { bitrateKbps: 1500, enabled: true, fps: 30, maxDimension: 720 },
            },
          },
          driver: "real",
        }));
        const front = await frontmostApp();
        try {
          const lease = await env.cli(
            ["lease", "--platform", "ios", "--agent-id", "ios-window", "--detach"],
            { timeout: DEVICE_READY_MS },
          );
          expect(lease.code, `lease failed: ${lease.stdout} ${lease.stderr}`).toBe(0);
          const grant = lease.json as {
            device: { id: string; driverDeviceId: string };
            lease: { id: string };
          };

          await assertDeviceHubReadable();
          await waitFor(async () => (await selectedInDeviceHub()) === grant.device.driverDeviceId, {
            interval: 1_000,
            label: "DeviceHub selected the leased simulator",
            timeout: 30_000,
          });
          expect(await frontmostApp(), "the front app changed").toBe(front);

          const created = await env.cli(["token", "create", "--role", "operator"]);
          expect(created.code, created.stderr).toBe(0);
          const response = await fetch(
            await deviceStreamUrl(`http://127.0.0.1:${String(port)}`, env.home, grant.device.id),
            {
              headers: { authorization: `Bearer ${(created.json as { secret: string }).secret}` },
              signal: AbortSignal.timeout(FRAME_BOUND),
            },
          );
          expect(response.status).toBe(200);
          const frames = await readFrames(response.body!.getReader(), (read) =>
            read.some((frame) => frame.tag === TAG.keyframe),
          );
          expect(frames.map((frame) => frame.tag)).toContain(TAG.keyframe);

          await env.cli(["release", grant.lease.id]).catch(() => undefined);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
          await execFileAsync("osascript", [
            "-e",
            `tell application id "com.apple.dt.Devices" to quit`,
          ]).catch(() => undefined);
        }
      },
    );
    it(
      "a leased simulator on Xcode's set takes the lease's label as its name",
      { timeout: 600_000 },
      async () => {
        const { env } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            drivers: { ios: { deviceSet: "default" } },
            http: { enabled: true, host: "127.0.0.1", port: httpPort },
            ios: { simulator: { headless: false } },
          },
          driver: "real",
        }));
        const nameOf = async (udid: string): Promise<string | undefined> => {
          const listed = await execFileAsync("xcrun", ["simctl", "list", "devices", "-j"]);
          const runtimes = (
            JSON.parse(listed.stdout) as {
              devices: Record<string, { name: string; udid: string }[]>;
            }
          ).devices;
          return Object.values(runtimes)
            .flat()
            .find((device) => device.udid === udid)?.name;
        };
        try {
          const labelled = await env.cli(
            [
              "lease",
              "--platform",
              "ios",
              "--agent-id",
              "ios-label",
              "--label",
              "feature-x",
              "--detach",
            ],
            { timeout: DEVICE_READY_MS },
          );
          expect(labelled.code, `lease failed: ${labelled.stdout} ${labelled.stderr}`).toBe(0);
          const grant = labelled.json as {
            device: { driverDeviceId: string };
            lease: { id: string };
          };
          expect(await nameOf(grant.device.driverDeviceId)).toBe("feature-x");
          await env.cli(["release", grant.lease.id]).catch(() => undefined);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
          await execFileAsync("osascript", [
            "-e",
            `tell application id "com.apple.dt.Devices" to quit`,
          ]).catch(() => undefined);
        }
      },
    );
    // why: only a real DeviceHub, started by the cases' window step, can be left running; pgrep
    // exits 1 when nothing matches, which execFile rejects, and that is the pass. The quit is an
    // AppleEvent the app answers before it exits, so the check polls for a few seconds.
    it("leaves DeviceHub not running when the file's cases are done", async () => {
      let running = "";
      const readRunning = async (): Promise<string> =>
        execFileAsync("pgrep", ["-x", "DeviceHub"]).then(
          ({ stdout }) => stdout.trim(),
          () => "",
        );
      await waitFor(async () => (running = await readRunning()) === "", {
        interval: 500,
        label: () => `DeviceHub still running as pid ${running}`,
        timeout: 15_000,
      });
      expect(running, "DeviceHub is still running").toBe("");
    });
  },
);
