import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { tarOf, type TarFixtureEntry } from "../src/test-support/tar.js";
import { ANDROID, DEVICE_READY_MS, IOS, withHttpDaemon } from "./helpers/index.js";

// why: a folder the push tests send into the app; `files/` is the folder an Android app owns, so a push to `.` must land its entry there.
async function writePayload(root: string): Promise<string> {
  const payload = join(root, "payload");
  await mkdir(join(payload, "files"), { recursive: true });
  await writeFile(join(payload, "hello.txt"), "hello from a push");
  await writeFile(join(payload, "files", "inner.txt"), "inner from a push");
  return payload;
}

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
    it(
      "a folder put with links keeps every accepted link inside the folder on the real volume, and refuses a link that takes the name of another entry as the volume reads it, and a link target the volume refuses as too long",
      { timeout: 600_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port: httpPort } },
          driver: "real",
        }));
        const clientHome = await mkdtemp(join(tmpdir(), "simlock-remote-links-"));
        try {
          const created = await env.cli(["token", "create", "--role", "agent"]);
          expect(created.code, created.stderr).toBe(0);
          const secret = (created.json as { secret: string }).secret;
          const remote = {
            env: {
              SIMLOCK_AGENT_ID: "remote-links",
              SIMLOCK_HOME: clientHome,
              SIMLOCK_TOKEN: secret,
              SIMLOCK_URL: `http://127.0.0.1:${String(port)}`,
            },
          };
          const lease = await env.cli(["lease", "--platform", "ios", "--detach"], {
            ...remote,
            timeout: DEVICE_READY_MS,
          });
          expect(lease.code, `lease failed: ${lease.stdout} ${lease.stderr}`).toBe(0);
          const leaseId = (lease.json as { lease: { id: string } }).lease.id;
          const putTar = async (name: string, entries: readonly TarFixtureEntry[]) =>
            fetch(`http://127.0.0.1:${String(port)}/v1/leases/${leaseId}/files/${name}/folder`, {
              body: tarOf(entries),
              headers: { Authorization: `Bearer ${secret}` },
              method: "PUT",
            });

          const accepted = await putTar("links", [
            { content: "t", name: "t" },
            { name: "d/e", type: "directory" },
            { linkname: "t", name: "l", type: "symlink" },
            { linkname: "../t", name: "d/up", type: "symlink" },
            { linkname: "../../t", name: "d/e/deep", type: "symlink" },
            { linkname: "d/up", name: "chain", type: "symlink" },
            { linkname: "missing/".repeat(20), name: "dangling", type: "symlink" },
          ]);
          const composed = "\u00e9".repeat(127);
          const refused = await Promise.all([
            // why: a case-insensitive volume reads `Dir` and `dir` as one name.
            putTar("case", [
              { content: "x", name: "Dir/f" },
              { linkname: "t", name: "dir", type: "symlink" },
            ]),
            // why: APFS reads a composed and a decomposed spelling as one name.
            putTar("unicode", [
              { content: "x", name: "\u00e9/f" },
              { linkname: "t", name: "e\u0301", type: "symlink" },
            ]),
            // why: a name of 254 bytes composed is 381 decomposed, which is over the 255-byte limit of a name.
            putTar("long", [
              { content: "x", name: `${composed}/f` },
              { linkname: "t", name: composed.normalize("NFD"), type: "symlink" },
            ]),
            // why: a target over the volume's own limit is refused by `symlink` itself.
            putTar("target", [{ linkname: "missing/".repeat(200), name: "far", type: "symlink" }]),
          ]);

          expect(accepted.status).toBe(201);
          expect(refused.map((answer) => answer.status)).toEqual([400, 400, 400, 400]);
          const [lease_folder] = await readdir(join(env.dataDirectory, "lease-files"));
          const folder = join(env.dataDirectory, "lease-files", lease_folder ?? "", "links");
          const inside = await realpath(folder);
          for (const link of ["l", "d/up", "d/e/deep", "chain"]) {
            expect((await lstat(join(folder, link))).isSymbolicLink(), link).toBe(true);
            expect(await realpath(join(folder, link)), link).toBe(join(inside, "t"));
          }
          expect(await readlink(join(folder, "dangling"))).toBe("missing/".repeat(20));
          expect(await readdir(join(env.dataDirectory, "lease-files", lease_folder ?? ""))).toEqual(
            ["links"],
          );

          const released = await env.cli(["release", leaseId], remote);
          expect(released.code, released.stderr).toBe(0);
        } finally {
          await rm(clientHome, { force: true, recursive: true });
        }
      },
    );
    it(
      "files push of a stored folder into the installed app writes it into the simulator's data container, where a read finds each file",
      { timeout: 600_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port: httpPort } },
          driver: "real",
        }));
        const clientHome = await mkdtemp(join(tmpdir(), "simlock-remote-push-"));
        try {
          const created = await env.cli(["token", "create", "--role", "agent"]);
          expect(created.code, created.stderr).toBe(0);
          const remote = {
            env: {
              SIMLOCK_AGENT_ID: "remote-push",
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
          const { device, lease: held } = lease.json as {
            device: { driverDeviceId: string };
            lease: { id: string };
          };

          const put = await env.cli(["files", "put", IOS.app], { ...remote, timeout: 120_000 });
          expect(put.code, `files put failed: ${put.stdout} ${put.stderr}`).toBe(0);
          const install = await env.cli(["simctl", "install", "AppductPlayground.app"], {
            ...remote,
            timeout: 120_000,
          });
          expect(install.code, `simctl install failed: ${install.stderr}`).toBe(0);

          const payload = await writePayload(clientHome);
          const stored = await env.cli(["files", "put", payload], { ...remote, timeout: 120_000 });
          expect(stored.code, `files put failed: ${stored.stdout} ${stored.stderr}`).toBe(0);
          const pushed = await env.cli(
            ["files", "push", "payload", "--app", IOS.bundleId, "--to", "Documents"],
            { ...remote, timeout: 120_000 },
          );
          expect(pushed.code, `files push failed: ${pushed.stdout} ${pushed.stderr}`).toBe(0);

          const container = await env.cli(
            ["simctl", "get_app_container", device.driverDeviceId, IOS.bundleId, "data"],
            { ...remote, timeout: 60_000 },
          );
          expect(container.code, `get_app_container failed: ${container.stderr}`).toBe(0);
          const documents = join(container.stdout.trim(), "Documents");
          expect(await readFile(join(documents, "hello.txt"), "utf8")).toBe("hello from a push");
          expect(await readFile(join(documents, "files", "inner.txt"), "utf8")).toBe(
            "inner from a push",
          );

          const pulled = await env.cli(
            ["files", "pull", "Documents", "--app", IOS.bundleId, "--name", "pulled"],
            { ...remote, timeout: 120_000 },
          );
          expect(pulled.code, `files pull failed: ${pulled.stdout} ${pulled.stderr}`).toBe(0);
          const target = join(clientHome, "pulled");
          const got = await env.cli(["files", "get", "pulled", "-o", target], {
            ...remote,
            timeout: 120_000,
          });
          expect(got.code, `files get failed: ${got.stdout} ${got.stderr}`).toBe(0);
          expect(await readFile(join(target, "hello.txt"), "utf8")).toBe("hello from a push");
          expect(await readFile(join(target, "files", "inner.txt"), "utf8")).toBe(
            "inner from a push",
          );

          const released = await env.cli(["release", held.id], remote);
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
    it(
      "files push of a stored folder with files/ in it to . twice leaves each file readable through run-as, and the app folder and files keep the modes they had",
      { timeout: 600_000 },
      async () => {
        const { env, port } = await withHttpDaemon((httpPort) => ({
          configOverrides: { http: { enabled: true, host: "127.0.0.1", port: httpPort } },
          driver: "real",
        }));
        const clientHome = await mkdtemp(join(tmpdir(), "simlock-remote-push-"));
        try {
          const created = await env.cli(["token", "create", "--role", "agent"]);
          expect(created.code, created.stderr).toBe(0);
          const remote = {
            env: {
              SIMLOCK_AGENT_ID: "remote-push",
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

          const asApp = async (...command: string[]): Promise<string> => {
            const ran = await env.cli(["adb", "shell", "run-as", ANDROID.bundleId, ...command], {
              ...remote,
              timeout: 60_000,
            });
            expect(
              ran.code,
              `run-as ${command.join(" ")} failed: ${ran.stdout} ${ran.stderr}`,
            ).toBe(0);
            return ran.stdout.trim();
          };
          await asApp("mkdir", "-p", "files");
          const modes = async (): Promise<string> => await asApp("stat", "-c", "%a", ".", "files");
          const before = await modes();

          const payload = await writePayload(clientHome);
          const stored = await env.cli(["files", "put", payload], { ...remote, timeout: 120_000 });
          expect(stored.code, `files put failed: ${stored.stdout} ${stored.stderr}`).toBe(0);
          for (const round of [1, 2]) {
            const pushed = await env.cli(
              ["files", "push", "payload", "--app", ANDROID.bundleId, "--to", "."],
              { ...remote, timeout: 120_000 },
            );
            expect(pushed.code, `push ${String(round)}: ${pushed.stdout} ${pushed.stderr}`).toBe(0);
            expect(await asApp("cat", "hello.txt")).toBe("hello from a push");
            expect(await asApp("cat", "files/inner.txt")).toBe("inner from a push");
          }
          expect(await modes()).toBe(before);

          const pulledFolder = await env.cli(
            ["files", "pull", "files", "--app", ANDROID.bundleId, "--name", "pulled"],
            { ...remote, timeout: 120_000 },
          );
          expect(
            pulledFolder.code,
            `files pull failed: ${pulledFolder.stdout} ${pulledFolder.stderr}`,
          ).toBe(0);
          const pulledFile = await env.cli(
            ["files", "pull", "hello.txt", "--app", ANDROID.bundleId],
            { ...remote, timeout: 120_000 },
          );
          expect(
            pulledFile.code,
            `files pull failed: ${pulledFile.stdout} ${pulledFile.stderr}`,
          ).toBe(0);
          const folderTarget = join(clientHome, "pulled");
          const gotFolder = await env.cli(["files", "get", "pulled", "-o", folderTarget], {
            ...remote,
            timeout: 120_000,
          });
          expect(gotFolder.code, `files get failed: ${gotFolder.stdout} ${gotFolder.stderr}`).toBe(
            0,
          );
          expect(await readFile(join(folderTarget, "inner.txt"), "utf8")).toBe("inner from a push");
          const gotFile = await env.cli(["files", "get", "hello.txt"], {
            ...remote,
            timeout: 120_000,
          });
          expect(gotFile.stdout).toBe("hello from a push");

          const released = await env.cli(["release", leaseId], remote);
          expect(released.code, released.stderr).toBe(0);
        } finally {
          await rm(clientHome, { force: true, recursive: true });
        }
      },
    );
  },
);
