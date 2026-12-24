import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createNetServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { REDROID_IMAGE_TAGS } from "../src/drivers/android/backends/redroid/index.js";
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

/** why: B36: the engine the daemon is aimed at is this loopback proxy to the operator's own, so a test stops the engine for the daemon alone (closing every connection) and brings it back at the same port, without touching the operator's Docker or Colima. */
function engineProxy(upstream: string) {
  const target = new URL(upstream);
  const sockets = new Set<Socket>();
  let server: Server | undefined;
  return {
    async up(port: number): Promise<void> {
      const next = createNetServer((client) => {
        const engine =
          target.protocol === "unix:"
            ? connect({ path: decodeURIComponent(target.pathname) })
            : connect(Number(target.port), target.hostname);
        for (const socket of [client, engine]) {
          sockets.add(socket);
          socket.once("close", () => sockets.delete(socket));
          socket.on("error", () => socket.destroy());
        }
        client.pipe(engine);
        engine.pipe(client);
      });
      await new Promise<void>((resolve, reject) => {
        next.once("error", reject);
        next.listen(port, "127.0.0.1", resolve);
      });
      server = next;
    },
    async down(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      const closing = server;
      server = undefined;
      if (closing !== undefined)
        await new Promise<void>((resolve) => closing.close(() => resolve()));
    },
  };
}

interface Granted {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly serial: string;
}

async function lease(
  env: TestEnv,
  requires: string,
  os?: string,
  agentId = "android-redroid",
): Promise<Granted> {
  const granted = await env.cli(
    [
      "lease",
      "--platform",
      "android",
      "--requires",
      requires,
      ...(os === undefined ? [] : ["--os", os]),
      "--agent-id",
      agentId,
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

/** why: the Done when line: the lane installs each image the way an operator does, through `simlock component install`, never `docker pull`. */
async function installImage(env: TestEnv, level: string): Promise<void> {
  const installed = await env.cli(["component", "install", "android", `redroid-${level}`], {
    timeout: 900_000,
  });
  expect(installed.code, `component install redroid-${level}: ${installed.stderr}`).toBe(0);
}

/** why: B17: where the first row of Settings is, as a fraction of the screen, the way the input socket takes a point. */
async function firstSettingsRow(
  env: TestEnv,
  serial: string,
): Promise<{ readonly x: number; readonly y: number }> {
  const size = /(\d+)x(\d+)/.exec(
    (await env.cli(["adb", "-s", serial, "shell", "wm size"])).stdout,
  );
  // why: `uiautomator dump /dev/tty` prints no hierarchy through a non-interactive adb shell, so the dump goes to a file that is read back.
  const dump = (
    await env.cli([
      "adb",
      "-s",
      serial,
      "shell",
      "uiautomator dump /sdcard/simlock-ui.xml >/dev/null && cat /sdcard/simlock-ui.xml",
    ])
  ).stdout;
  const row = /resource-id="android:id\/title"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(
    dump,
  );
  if (size === null || row === null) throw new Error(`no row of Settings to tap in: ${dump}`);
  const [, width, height] = size.map(Number);
  const [, left, top, right, bottom] = row.map(Number);
  return {
    x: (left! + right!) / 2 / width!,
    y: (top! + bottom!) / 2 / height!,
  };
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
          for (const level of Object.keys(REDROID_IMAGE_TAGS)) {
            await installImage(env, level);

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
      "streams a Redroid screen, lands a home button and a tap from the input socket, serves a page through a reverse tunnel, keeps the serial across a daemon restart, and runs beside an avd emulator on one worker",
      { timeout: 1_800_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            android: { redroid: { context: CONTEXT }, virtualDevices: ["avd", "redroid"] },
            capabilities: {
              input: { enabled: true },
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

            // why: B17: a tap through the input socket lands where the device draws it: the first row of Settings opens its own page.
            const reopened = await env.cli([
              "adb",
              "-s",
              granted.serial,
              "shell",
              "am start -W -a android.settings.SETTINGS",
            ]);
            expect(reopened.code, reopened.stderr).toBe(0);
            const row = await firstSettingsRow(env, granted.serial);
            socket.send(0x03, { type: "begin", x: row.x, y: row.y });
            socket.send(0x03, { type: "end", x: row.x, y: row.y });
            await waitFor(
              async () =>
                (
                  await env.cli([
                    "adb",
                    "-s",
                    granted.serial,
                    "shell",
                    "dumpsys activity activities | grep ResumedActivity",
                  ])
                ).stdout.includes("SubSettings"),
              { interval: 1_000, label: "the page of the row a tap landed on", timeout: 30_000 },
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
          const emulator = await lease(env, "avd", undefined, "android-avd");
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
          const devices = (await env.cli(["list", "--devices"])).json as {
            address: string;
            id: string;
          }[];
          expect(devices.find((device) => device.id === granted.deviceId)?.address).toBe(
            granted.serial,
          );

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

    it(
      "ends a Redroid lease while the engine is down, keeps its container until the engine answers again, and then reclaims it",
      { timeout: 1_800_000 },
      async () => {
        const endpoint = (
          await docker(["context", "inspect", CONTEXT, "--format", "{{.Endpoints.docker.Host}}"])
        ).trim();
        const engine = engineProxy(endpoint);
        const { port: enginePort } = await startOnFreePort(
          async (candidate) => await engine.up(candidate),
        );
        const { env } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            android: {
              redroid: { host: `tcp://127.0.0.1:${String(enginePort)}` },
              virtualDevices: ["avd", "redroid"],
            },
            http: { enabled: true, host: "127.0.0.1", port: httpPort },
            warmPool: { learn: false },
          },
          driver: "real",
        }));
        try {
          const level = Object.keys(REDROID_IMAGE_TAGS).at(-1) ?? "";
          await installImage(env, level);
          const granted = await lease(env, "redroid", level);

          await engine.down();
          expect((await env.cli(["release", granted.leaseId])).code).toBe(0);
          // why: B36: with the engine down the device stays `reclaiming` and its container stays where it is.
          expect(await containersOf(env)).not.toBe("");

          await engine.up(enginePort);
          await waitFor(async () => (await containersOf(env)) === "", {
            interval: 2_000,
            label: "the container reclaimed once the engine answers again",
            timeout: 180_000,
          });
        } finally {
          await engine.up(enginePort).catch(() => undefined);
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
          await engine.down();
        }
      },
    );

    it(
      "android.dnsServers: a Redroid lease's container boots with redroid_net_ndns and one redroid_net_dns<n> per server, and its guest resolves no name when they answer nothing",
      { timeout: 900_000 },
      async () => {
        // why: TEST-NET-1 addresses nothing answers, so the case needs no VPN or network; Redroid sorts the servers, so the two are given in sorted order.
        const servers = ["192.0.2.1", "192.0.2.2"];
        const { env } = await withHttpDaemon((httpPort) => ({
          configOverrides: {
            android: {
              dnsServers: servers.join(","),
              redroid: { context: CONTEXT },
              virtualDevices: ["avd", "redroid"],
            },
            http: { enabled: true, host: "127.0.0.1", port: httpPort },
            warmPool: { learn: false },
          },
          driver: "real",
        }));
        try {
          const level = "34";
          await installImage(env, level);
          const granted = await lease(env, "redroid", level);
          const container = await containersOf(env);
          expect(container, "one container of this instance").toMatch(/^\S+$/);

          const args = JSON.parse(
            await docker(["inspect", "--format", "{{json .Args}}", container]),
          ) as string[];
          expect(args).toEqual(
            expect.arrayContaining([
              "androidboot.redroid_net_ndns=2",
              "androidboot.redroid_net_dns1=192.0.2.1",
              "androidboot.redroid_net_dns2=192.0.2.2",
            ]),
          );
          const ndns = await env.cli([
            "adb",
            "-s",
            granted.serial,
            "shell",
            "getprop",
            "ro.boot.redroid_net_ndns",
          ]);
          expect(ndns.stdout.trim()).toBe("2");
          const lookup = await env.cli(
            ["adb", "-s", granted.serial, "shell", "ping", "-c", "1", "-W", "3", "example.com"],
            { timeout: 60_000 },
          );
          expect(`${lookup.stdout}${lookup.stderr}`).toMatch(/unknown host/i);
          expect((await env.cli(["release", granted.leaseId])).code).toBe(0);
        } finally {
          await env
            .cli(["nuke", "--delete-devices", "--yes"], { timeout: 180_000 })
            .catch(() => undefined);
        }
      },
    );
  },
);
