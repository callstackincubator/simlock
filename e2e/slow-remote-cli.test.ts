import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ANDROID, DEVICE_READY_MS, IOS, withHttpDaemon } from "./helpers/index.js";

describe.skipIf(process.platform !== "darwin")(
  "the CLI against a worker's HTTP address (real simulator)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "leases, reports status, runs simctl and releases from a data folder with no daemon, each exiting 0, and starts no second daemon",
      { timeout: 480_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port: httpPort } },
          driver: "real",
        }));
        const clientHome = await mkdtemp(join(tmpdir(), "simlock-remote-cli-"));
        try {
          const created = await env.cli(["token", "create", "--role", "agent"]);
          expect(created.code, created.stderr).toBe(0);
          const remote = {
            env: {
              SIMLOCK_AGENT_ID: "remote-cli",
              SIMLOCK_HOME: clientHome,
              SIMLOCK_TOKEN: (created.json as { secret: string }).secret,
              SIMLOCK_URL: `http://127.0.0.1:${String(port)}`,
            },
          };

          const lease = await env.cli(["lease", "--platform", "ios", "--detach"], {
            ...remote,
            timeout: DEVICE_READY_MS,
          });
          expect(lease.code, `lease failed: ${lease.stdout} ${lease.stderr}`).toBe(0);
          const leaseId = (lease.json as { lease: { id: string } }).lease.id;

          const status = await env.cli(["status", "--json"], remote);
          expect(status.code, status.stderr).toBe(0);
          const apps = await env.cli(["simctl", "listapps"], { ...remote, timeout: 60_000 });
          expect(apps.code, `simctl failed: ${apps.stdout} ${apps.stderr}`).toBe(0);
          const released = await env.cli(["release", leaseId], remote);
          expect(released.code, released.stderr).toBe(0);

          expect(await readdir(clientHome)).not.toContain("instance.json");
          expect(await readdir(clientHome)).not.toContain("daemon.log");
        } finally {
          await rm(clientHome, { force: true, recursive: true });
        }
      },
    );
    it(
      "files put of a simulator app folder, then simctl install and launch of it, exit 0",
      { timeout: 600_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port: httpPort } },
          driver: "real",
        }));
        const clientHome = await mkdtemp(join(tmpdir(), "simlock-remote-folder-"));
        try {
          const created = await env.cli(["token", "create", "--role", "agent"]);
          expect(created.code, created.stderr).toBe(0);
          const remote = {
            env: {
              SIMLOCK_AGENT_ID: "remote-folder",
              SIMLOCK_HOME: clientHome,
              SIMLOCK_TOKEN: (created.json as { secret: string }).secret,
              SIMLOCK_URL: `http://127.0.0.1:${String(port)}`,
            },
          };

          const lease = await env.cli(["lease", "--platform", "ios", "--detach"], {
            ...remote,
            timeout: DEVICE_READY_MS,
          });
          expect(lease.code, `lease failed: ${lease.stdout} ${lease.stderr}`).toBe(0);
          const leaseId = (lease.json as { lease: { id: string } }).lease.id;

          const put = await env.cli(["files", "put", IOS.app], { ...remote, timeout: 120_000 });
          expect(put.code, `files put failed: ${put.stdout} ${put.stderr}`).toBe(0);
          expect(put.json).toMatchObject({ kind: "folder", name: "AppductPlayground.app" });
          const install = await env.cli(["simctl", "install", "AppductPlayground.app"], {
            ...remote,
            timeout: 120_000,
          });
          expect(install.code, `simctl install failed: ${install.stdout} ${install.stderr}`).toBe(
            0,
          );
          const launch = await env.cli(["simctl", "launch", IOS.bundleId], {
            ...remote,
            timeout: 60_000,
          });
          expect(launch.code, `simctl launch failed: ${launch.stdout} ${launch.stderr}`).toBe(0);

          const released = await env.cli(["release", leaseId], remote);
          expect(released.code, released.stderr).toBe(0);
        } finally {
          await rm(clientHome, { force: true, recursive: true });
        }
      },
    );
  },
);

describe(
  "the CLI uploads a build to a worker's HTTP address and installs it (real emulator)",
  { tags: ["slow", "android"] },
  () => {
    it(
      "files put then adb install of the uploaded file exits 0, and the emulator lists the app",
      { timeout: 600_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port: httpPort } },
          driver: "real",
        }));
        const clientHome = await mkdtemp(join(tmpdir(), "simlock-remote-files-"));
        try {
          const created = await env.cli(["token", "create", "--role", "agent"]);
          expect(created.code, created.stderr).toBe(0);
          const remote = {
            env: {
              SIMLOCK_AGENT_ID: "remote-files",
              SIMLOCK_HOME: clientHome,
              SIMLOCK_TOKEN: (created.json as { secret: string }).secret,
              SIMLOCK_URL: `http://127.0.0.1:${String(port)}`,
            },
          };

          const lease = await env.cli(["lease", "--platform", "android", "--detach"], {
            ...remote,
            timeout: DEVICE_READY_MS,
          });
          expect(lease.code, `lease failed: ${lease.stdout} ${lease.stderr}`).toBe(0);
          const leaseId = (lease.json as { lease: { id: string } }).lease.id;

          const put = await env.cli(["files", "put", ANDROID.app], { ...remote, timeout: 120_000 });
          expect(put.code, `files put failed: ${put.stdout} ${put.stderr}`).toBe(0);
          const install = await env.cli(["adb", "install", "AppductPlayground.apk"], {
            ...remote,
            timeout: 120_000,
          });
          expect(install.code, `adb install failed: ${install.stdout} ${install.stderr}`).toBe(0);
          const packages = await env.cli(["adb", "shell", "pm", "list", "packages"], {
            ...remote,
            timeout: 60_000,
          });
          expect(packages.stdout).toContain(`package:${ANDROID.bundleId}`);

          const released = await env.cli(["release", leaseId], remote);
          expect(released.code, released.stderr).toBe(0);
        } finally {
          await rm(clientHome, { force: true, recursive: true });
        }
      },
    );
  },
);
