import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { REDROID_IMAGE_TAGS, REDROID_REPOSITORY } from "../src/drivers/android/redroid/index.js";
import {
  DEVICE_READY_MS,
  deviceStreamUrl,
  startOnFreePort,
  openInputSocket,
  readScreenFrames,
  SCREEN_TAGS,
  waitFor,
  withHttpDaemon,
  type TestEnv,
} from "./helpers/index.js";
import { ANDROID_SDK } from "./helpers/test-android-sdk.js";

const execFileAsync = promisify(execFile);

// why: the operator's engine, as the Done when line puts it: Colima on a Mac with binder loaded; another engine is named by this variable.
const CONTEXT = process.env.SIMLOCK_REDROID_CONTEXT ?? "colima";

async function docker(args: readonly string[], timeout = 300_000): Promise<string> {
  const { stdout } = await execFileAsync("docker", ["--context", CONTEXT, ...args], { timeout });
  return stdout;
}

// why: this lane needs a Linux engine that answers, and a host without one skips it instead of failing it.
const ENGINE_LINUX: boolean = await docker(["info", "--format", "{{.OSType}}"], 15_000).then(
  (stdout) => stdout.trim() === "linux",
  () => false,
);

interface Granted {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly serial: string;
}

async function lease(env: TestEnv, requires: string, os?: string): Promise<Granted> {
  const granted = await env.cli(
    [
      "lease",
      "--platform",
      "android",
      "--requires",
      requires,
      ...(os === undefined ? [] : ["--os", os]),
      "--agent-id",
      "android-redroid",
      "--detach",
    ],
    { timeout: DEVICE_READY_MS },
  );
  expect(granted.code, `lease failed: ${granted.stdout} ${granted.stderr}`).toBe(0);
  const json = granted.json as {
    device: { address: string; id: string };
    lease: { id: string };
  };
  return { deviceId: json.device.id, leaseId: json.lease.id, serial: json.device.address };
}

async function instanceId(env: TestEnv): Promise<string> {
  const stored = JSON.parse(await readFile(join(env.home, "instance.json"), "utf8")) as {
    instanceId: string;
  };
  return stored.instanceId;
}

/** why: the Done when line: nothing of this instance is left on the engine once the leases have ended. */
async function containersOf(env: TestEnv): Promise<string> {
  const id = await instanceId(env);
  return (
    await docker(["ps", "-a", "--filter", `label=simlock.instance=${id}`, "--format", "{{.Names}}"])
  ).trim();
}

describe.skipIf(ANDROID_SDK === undefined || !ENGINE_LINUX)(
  "Redroid devices on a real Docker engine",
  { tags: ["slow", "android"] },
  () => {
    it(
      "leases each installed image with --requires redroid at a loopback serial that answers adb and boots, gives the next lease none of the first's data, and leaves no container once the leases end",
      { timeout: 1_800_000 },
      async () => {
        const { env } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            android: { redroid: { context: CONTEXT }, virtualDevices: ["avd", "redroid"] },
            http: { enabled: true, host: "127.0.0.1", port: httpPort },
            warmPool: { learn: false },
          },
          driver: "real",
        }));
        try {
          for (const [level, tag] of Object.entries(REDROID_IMAGE_TAGS)) {
            // why: `component install` arrives in #2052, so the lane pulls what the table names.
            await docker(["pull", `${REDROID_REPOSITORY}:${tag}`], 900_000);

            const first = await lease(env, "redroid", level);
            expect(first.serial, `API level ${level}`).toMatch(/^127\.0\.0\.1:57\d\d$/);
            const booted = await env.cli([
              "adb",
              "-s",
              first.serial,
              "shell",
              "getprop",
              "sys.boot_completed",
            ]);
            expect(booted.stdout.trim(), `API level ${level}`).toBe("1");
            const framework = await env.cli([
              "adb",
              "-s",
              first.serial,
              "shell",
              "pm",
              "path",
              "android",
            ]);
            expect(framework.stdout, `API level ${level}`).toContain("package:");
            const refused = await env.cli(["adb", "emu", "avd", "name"]);
            expect(refused.code).not.toBe(0);
            await env.cli(["adb", "-s", first.serial, "shell", "touch", "/data/local/tmp/m"]);
            expect(
              (await env.cli(["adb", "-s", first.serial, "shell", "ls", "/data/local/tmp"])).stdout,
            ).toContain("m");
            expect((await env.cli(["release", first.leaseId])).code).toBe(0);
            await waitFor(async () => (await containersOf(env)) === "", {
              interval: 1_000,
              label: `no container left after the lease of API level ${level}`,
              timeout: 120_000,
            });

            const second = await lease(env, "redroid", level);
            const left = await env.cli([
              "adb",
              "-s",
              second.serial,
              "shell",
              "ls",
              "/data/local/tmp",
            ]);
            expect(left.stdout.split(/\s+/), `API level ${level}`).not.toContain("m");
            expect((await env.cli(["release", second.leaseId])).code).toBe(0);
          }
          await waitFor(async () => (await containersOf(env)) === "", {
            interval: 1_000,
            label: "no container of this instance on the engine",
            timeout: 120_000,
          });
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
        }
      },
    );

    it(
      "streams a Redroid screen, lands a home button from the input socket, serves a page through a reverse tunnel, keeps the serial across a daemon restart, and runs beside an avd emulator on one worker",
      { timeout: 1_800_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            android: { redroid: { context: CONTEXT }, virtualDevices: ["avd", "redroid"] },
            capabilities: {
              stream: { bitrateKbps: 1500, enabled: true, fps: 30, maxDimension: 720 },
              tunnel: { enabled: true },
            },
            http: { enabled: true, host: "127.0.0.1", port: httpPort },
            warmPool: { learn: false },
          },
          driver: "real",
        }));
        const baseUrl = `http://127.0.0.1:${String(port)}`;
        const page = createServer((_request, response) => {
          response.writeHead(200, { "content-type": "text/plain" }).end("simlock-redroid-ok");
        });
        try {
          const level = Object.keys(REDROID_IMAGE_TAGS).at(-1) ?? "";
          const granted = await lease(env, "redroid", level);
          const created = await env.cli(["token", "create", "--role", "operator"]);
          expect(created.code, created.stderr).toBe(0);
          const secret = (created.json as { secret: string }).secret;

          const streamUrl = await deviceStreamUrl(baseUrl, env.home, granted.deviceId);
          const response = await fetch(streamUrl, {
            headers: { authorization: `Bearer ${secret}` },
          });
          expect(response.status).toBe(200);
          const reader = response.body?.getReader();
          if (reader === undefined) throw new Error("the stream answered without a body");
          const frames = await readScreenFrames(reader, (read) =>
            read.some((frame) => frame.tag === SCREEN_TAGS.keyframe),
          );
          await reader.cancel();
          expect(frames.map((frame) => frame.tag).slice(0, 3)).toEqual([
            SCREEN_TAGS.meta,
            SCREEN_TAGS.description,
            SCREEN_TAGS.keyframe,
          ]);

          const opened = await env.cli([
            "adb",
            "-s",
            granted.serial,
            "shell",
            "am start -W -a android.settings.SETTINGS",
          ]);
          expect(opened.code, opened.stderr).toBe(0);
          const socket = await openInputSocket(port, granted.leaseId, secret);
          try {
            await socket.waitForTag(0x83);
            socket.send(0x04, { button: "home" });
            await waitFor(
              async () =>
                !(
                  await env.cli([
                    "adb",
                    "-s",
                    granted.serial,
                    "shell",
                    "dumpsys activity activities | grep ResumedActivity",
                  ])
                ).stdout.includes("com.android.settings"),
              { interval: 1_000, label: "the home screen after a home button", timeout: 30_000 },
            );
          } finally {
            socket.close();
          }

          const { port: callerPort } = await startOnFreePort(
            async (candidate) =>
              await new Promise<void>((resolve, reject) => {
                page.once("error", reject);
                page.listen(candidate, "127.0.0.1", resolve);
              }),
          );
          const tunnel = env.cliBackground([
            "--token",
            secret,
            "tunnel",
            "reverse",
            String(callerPort),
            "--url",
            baseUrl,
            "--lease",
            granted.leaseId,
          ]);
          expect(await tunnel.firstStdoutLine(60_000)).toBe(
            `reverse device:${String(callerPort)} -> localhost:${String(callerPort)} (lease ${granted.leaseId})`,
          );
          await waitFor(
            async () =>
              (
                await env.cli([
                  "adb",
                  "-s",
                  granted.serial,
                  "shell",
                  `(printf 'GET / HTTP/1.0\\r\\n\\r\\n'; sleep 2) | nc 127.0.0.1 ${String(callerPort)}`,
                ])
              ).stdout.includes("simlock-redroid-ok"),
            {
              interval: 1_000,
              label: "the Redroid device reading the caller's page through reverse",
              timeout: 60_000,
            },
          );
          tunnel.kill("SIGINT");
          expect((await tunnel.waitForExit(10_000)).code).toBe(0);

          // why: an avd emulator and a Redroid device are leased from one worker, each on its own backend.
          const emulator = await lease(env, "avd");
          expect(emulator.serial).toMatch(/^emulator-\d+$/);
          expect(granted.serial).toMatch(/^127\.0\.0\.1:57\d\d$/);

          await env.restartDaemon();
          const stillThere = await env.cli([
            "adb",
            "-s",
            granted.serial,
            "shell",
            "getprop",
            "sys.boot_completed",
          ]);
          expect(stillThere.stdout.trim()).toBe("1");
          const listed = await env.cli(["list", "--leases"]);
          expect(JSON.stringify(listed.json)).toContain(granted.serial);

          expect((await env.cli(["release", emulator.leaseId])).code).toBe(0);
          expect((await env.cli(["release", granted.leaseId])).code).toBe(0);
          await waitFor(async () => (await containersOf(env)) === "", {
            interval: 1_000,
            label: "no container of this instance on the engine",
            timeout: 120_000,
          });
        } finally {
          await new Promise<void>((resolve) => page.close(() => resolve()));
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
        }
      },
    );
  },
);
