import { execFile } from "node:child_process";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assertPinnedAgentDevice,
  cleanupAgents,
  DEVICE_READY_MS,
  FIRST_SNAPSHOT,
  freeLoopbackPort,
  IOS,
  listLeases,
  makeAgent,
  newAgentToken,
  ok,
  waitForAgentDevice,
  withDaemon,
  withHttpDaemon,
  withSharedDaemon,
  type Agent,
  type SharedTestEnv,
} from "./helpers/index.js";
import {
  emptyDeviceSet,
  iosDeviceSet,
  simctlInSet,
  sweepStaleDeviceSets,
} from "./helpers/ios-device-set.js";
import { installLaunchdLookalike, installProbe } from "./helpers/sandbox-probe.js";

const execFileAsync = promisify(execFile);
const JAIL_PROGRAM = join(import.meta.dirname, "..", "dist", "jail", "simlock-jail");

async function output(command: string, args: readonly string[]): Promise<string> {
  return (await execFileAsync(command, [...args])).stdout;
}

/** why: the root `launchd_sim` of a simulator is the one process of the lease's UDID whose parent is `launchd`. */
async function rootLaunchd(udid: string): Promise<number> {
  const lines = (await output("ps", ["-axo", "pid=,ppid=,command="])).split("\n");
  const found = lines.find((line) => line.includes("launchd_sim") && line.includes(udid));
  if (found === undefined) throw new Error(`no launchd_sim found for ${udid}`);
  return Number(found.trim().split(/\s+/)[0]);
}

// why: a shutdown simlock did not make, here from the host, ends the root `launchd_sim`, and agent-device's next command boots the device again through the xcrun folder simlock put first on its PATH.
async function bootAfterHostShutdown(
  deviceSet: string,
  udid: string,
  home: string,
  oldRoot: number,
): Promise<number> {
  const stateOf = async (): Promise<string> =>
    (await simctlInSet(deviceSet, ["list", "devices"])).stdout
      .split("\n")
      .find((line) => line.includes(udid)) ?? "";
  await simctlInSet(deviceSet, ["shutdown", udid]).catch(() => undefined);
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await stateOf()).includes("Shutdown")) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const booted = (await stateOf()).includes("(Booted)");
  if (!booted) {
    // why: agent-device runs `xcrun simctl boot` through the folder simlock put first on its PATH.
    const bootOnce = () =>
      execFileAsync("xcrun", ["simctl", "--set", deviceSet, "boot", udid], {
        env: { ...process.env, PATH: `${home}/jail/bin:${process.env.PATH ?? ""}` },
      });
    // why: under the lane's load CoreSimulator sometimes interrupts a boot ("could not bind to session"), and a second try succeeds.
    await bootOnce()
      .catch(() => bootOnce())
      .catch(() => bootOnce());
  }
  // why: a probe spawned before the boot settles fails with a launchd spawn error.
  await simctlInSet(deviceSet, ["bootstatus", udid]);
  const rebooted = await rootLaunchd(udid);
  expect(rebooted, "a new root launchd_sim after the boot").not.toBe(oldRoot);
  return rebooted;
}

describe.skipIf(
  process.platform !== "darwin" || process.env.SIMLOCK_E2E_AGENT_DEVICE === undefined,
)("a sandboxed worker (real simulator)", { tags: ["slow", "ios"] }, () => {
  it(
    "leases a simulator whose root launchd_sim passes simlock-jail check, an app in it is refused the worker's home folder, and agent-device's simulator daemon finds simlock's xcrun first on its PATH",
    { timeout: 600_000 },
    async () => {
      await sweepStaleDeviceSets();
      const pinned = await assertPinnedAgentDevice("ios");
      const env = await withDaemon({
        configOverrides: {
          capabilities: { "agent-device": { command: pinned, enabled: true } },
          ios: { sandbox: { enabled: true } },
        },
        driver: "real",
      });

      const lease = await env.cli(
        ["lease", "--platform", "ios", "--agent-id", "ios-sandbox", "--detach"],
        { timeout: 300_000 },
      );
      expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
      const grant = lease.json as { device: { driverDeviceId: string }; lease: { id: string } };
      const udid = grant.device.driverDeviceId;

      const root = await rootLaunchd(udid);
      const checked = await execFileAsync(JAIL_PROGRAM, ["check", String(root)]).then(
        () => 0,
        (error: { code?: number }) => error.code ?? 1,
      );
      expect(checked, "simlock-jail check on the root launchd_sim").toBe(0);

      // why: `launchd_sim` reads the token file before it enters the sandbox, which closes the file to it; the simulator's socket folders carry the token only if that read happened.
      const token = (await readFile(join(env.home, "jail", udid, "token"), "utf8")).trim();
      const socketFolders = await readdir("/private/var/tmp");
      expect(
        socketFolders.some((name) => name.startsWith(`com.apple.launchd.${token}`)),
        "a socket folder of launchd_sim named with the simulator's token",
      ).toBe(true);

      // why: a program started in the simulator is under its sandbox, so the worker's home folder is closed to it.
      const listing = await simctlInSet(iosDeviceSet(env.home), [
        "spawn",
        udid,
        "/bin/ls",
        homedir(),
      ]).then(
        () => "listed",
        () => "refused",
      );
      expect(listing, "an app in the simulator must not list the worker's home").toBe("refused");

      // why: the supervisor puts the resolved home in the daemon's command line, and /tmp is a link to /private/tmp on macOS.
      const resolvedHome = await realpath(env.home);
      const daemons = await output("pgrep", ["-f", "--", `--simlock-home=${resolvedHome}`]);
      const environments = await Promise.all(
        daemons
          .split("\n")
          .filter(Boolean)
          .map((pid) => output("ps", ["eww", "-o", "command=", "-p", pid])),
      );
      expect(
        environments.some((text) => text.includes(`PATH=${env.home}/jail/bin:`)),
        "agent-device's simulator daemon has simlock's xcrun folder first on its PATH",
      ).toBe(true);

      const release = await env.cli(["release", grant.lease.id]);
      expect(release.code, `release failed: ${release.stderr}`).toBe(0);
    },
  );

  it(
    "a grant opens a port for a running app and a release closes it, an app cannot issue or reuse a grant, signal or exec the root launchd_sim but can kill a program that only carries its name, its launchctl reboot leaves the same root launchd_sim, and after a host shutdown agent-device's boot is sandboxed and a token bound to the old launchd_sim is skipped",
    { timeout: 900_000 },
    async () => {
      await sweepStaleDeviceSets();
      const port = 49_321;
      const env = await withDaemon({
        configOverrides: { ios: { sandbox: { enabled: true, reversePorts: [port] } } },
        driver: "real",
      });
      const lease = await env.cli(
        ["lease", "--platform", "ios", "--agent-id", "ios-sandbox-grants", "--detach"],
        { timeout: 300_000 },
      );
      expect(lease.code, `lease failed: ${lease.stderr}`).toBe(0);
      const grant = lease.json as { device: { driverDeviceId: string }; lease: { id: string } };
      const udid = grant.device.driverDeviceId;
      const deviceSet = iosDeviceSet(env.home);
      const root = await rootLaunchd(udid);
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      try {
        let probe = await installProbe(join(env.home, "probe"), join(deviceSet, udid, "data"));
        const ask = async (...args: string[]) =>
          (await simctlInSet(deviceSet, ["spawn", udid, probe, ...args])).stdout.trim();
        const folder = join(env.home, "jail", udid);
        const loopback = `com.simlock.loopback.${udid}.${String(port)}`;
        const acknowledged = async (line: number) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const text = await readFile(join(folder, "ack"), "utf8").catch(() => "");
            if (Number(text.trim()) >= line) return;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error(`the library did not acknowledge line ${String(line)}`);
        };

        expect(await ask("connect", String(port)), "a listed port before its grant").toBe(
          "refused",
        );
        const token = (
          await execFileAsync(JAIL_PROGRAM, ["issue", "generic", loopback, String(root)])
        ).stdout.trim();
        await appendFile(join(folder, "grants"), `1 grant ${loopback} ${token}\n`);
        await acknowledged(1);
        expect(await ask("connect", String(port)), "after the grant").toBe("open");
        await appendFile(join(folder, "grants"), `2 release ${loopback}\n`);
        await acknowledged(2);
        expect(await ask("connect", String(port)), "after the release").toBe("refused");

        expect(await ask("issue-generic", loopback), "a generic self-issue").toBe("refused");
        expect(
          await ask("issue-file", `com.simlock.read.${udid}`, homedir()),
          "a file self-issue",
        ).toBe("refused");
        expect(
          await ask("consume", token, String(port)),
          "a token copied from the grants file",
        ).toBe("refused");

        for (const signal of [9, 15, 19]) {
          expect(await ask("kill", String(root), String(signal)), `signal ${String(signal)}`).toBe(
            "refused",
          );
        }
        const program = (await output("ps", ["-o", "comm=", "-p", String(root)])).trim();
        expect(await ask("exec", program), "an exec of launchd_sim").toBe("refused");
        // why: kill(-1) signals every process the app may signal, the probe itself included, so its own exit is a kill and not a failure.
        await ask("killall").catch(() => "");
        expect(
          (await output("ps", ["-o", "pid=", "-p", String(root)])).trim(),
          "the root launchd_sim after kill(-1)",
        ).toBe(String(root));

        // why: the profile refuses a signal to a process by launchd's signing identifier and Apple's signature together, so an ad-hoc program that only carries the name stays killable.
        const lookalike = await installLaunchdLookalike(probe);
        const waiting = simctlInSet(deviceSet, ["spawn", udid, lookalike, "wait"]).catch(
          () => undefined,
        );
        // why: the host's `simctl spawn` process carries the same path further along its command line, and an app may not signal it, so only the line that starts with the program is the app.
        let lookalikePid = "";
        for (let attempt = 0; attempt < 50 && lookalikePid === ""; attempt++) {
          const lines = (await output("ps", ["-axo", "pid=,command="])).split("\n");
          lookalikePid =
            lines
              .find((line) =>
                line
                  .trim()
                  .replace(/^\d+\s+/, "")
                  .startsWith(`${lookalike} wait`),
              )
              ?.trim()
              .split(/\s+/)[0] ?? "";
          if (lookalikePid === "") await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(lookalikePid, "the lookalike program is running in the simulator").not.toBe("");
        expect(await ask("kill", lookalikePid, "9"), "a kill of the lookalike").toBe("sent");
        await waiting;

        const refusal = await simctlInSet(deviceSet, [
          "spawn",
          udid,
          "/bin/launchctl",
          "reboot",
          "system",
        ]).then(
          () => "accepted",
          (error: Error & { stderr?: string }) => `${error.message}\n${error.stderr ?? ""}`,
        );
        expect(refusal, "the app's launchctl reboot").toContain("Operation not permitted");
        // why: a reboot the simulator accepted late would show only after launchd_sim restarts, so the root is read again after a wait.
        await new Promise((resolve) => setTimeout(resolve, 5000));
        expect(
          await rootLaunchd(udid),
          "the root launchd_sim after the app's launchctl reboot",
        ).toBe(root);
        const rebooted = await bootAfterHostShutdown(deviceSet, udid, env.home, root);
        // why: a boot clears the simulator's tmp folder, which held the probe.
        probe = await installProbe(join(env.home, "probe"), join(deviceSet, udid, "data"));
        const checked = await execFileAsync(JAIL_PROGRAM, ["check", String(rebooted)]).then(
          () => 0,
          (error: { code?: number }) => error.code ?? 1,
        );
        expect(checked, "simlock-jail check on the root launchd_sim agent-device booted").toBe(0);

        // why: the grants file outlives a boot simlock did not make, and the token copied before it is bound to the old root, so its line fails; the line after it still applies.
        await appendFile(join(folder, "grants"), `3 grant ${loopback} ${token}\n`);
        await acknowledged(3);
        expect(
          await ask("connect", String(port)),
          "after a token bound to the old launchd_sim",
        ).toBe("refused");
        const renewed = (
          await execFileAsync(JAIL_PROGRAM, ["issue", "generic", loopback, String(rebooted)])
        ).stdout.trim();
        await appendFile(join(folder, "grants"), `4 grant ${loopback} ${renewed}\n`);
        await acknowledged(4);
        expect(await ask("connect", String(port)), "after a token for the new launchd_sim").toBe(
          "open",
        );
      } finally {
        server.close();
        await env.cli(["release", grant.lease.id]);
      }
    },
  );

  it(
    "installs an .ipa and adds a photo from the lease's folder, and the sandbox refuses a worker path outside it",
    { timeout: 600_000 },
    async () => {
      const { env, port } = await withHttpDaemon((httpPort) => ({
        configOverrides: {
          http: { enabled: true, host: "127.0.0.1", port: httpPort },
          ios: { sandbox: { enabled: true } },
        },
        driver: "real",
      }));
      const clientHome = await mkdtemp(join(tmpdir(), "simlock-sandbox-files-"));
      try {
        const created = await env.cli(["token", "create", "--role", "agent"]);
        expect(created.code, created.stderr).toBe(0);
        const remote = {
          env: {
            SIMLOCK_AGENT_ID: "sandbox-files",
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

        // why: a folder cannot be uploaded, so the fixture app is packed as an .ipa; the photo is a 1x1 PNG.
        // An .ipa holds the app under `Payload/`, which `--keepParent` keeps: without it simctl
        // finds no bundle ID.
        const payload = join(clientHome, "Payload");
        await mkdir(payload, { recursive: true });
        await cp(IOS.app, join(payload, "App.app"), { recursive: true });
        const ipa = join(clientHome, "App.ipa");
        await execFileAsync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", payload, ipa]);
        const photo = join(clientHome, "photo.png");
        await writeFile(
          photo,
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            "base64",
          ),
        );
        for (const file of [ipa, photo]) {
          const put = await env.cli(["files", "put", file], { ...remote, timeout: 120_000 });
          expect(put.code, `files put failed: ${put.stdout} ${put.stderr}`).toBe(0);
        }

        const installed = await env.cli(["simctl", "install", "App.ipa"], {
          ...remote,
          timeout: 120_000,
        });
        expect(installed.code, `install failed: ${installed.stdout} ${installed.stderr}`).toBe(0);
        const added = await env.cli(["simctl", "addmedia", "photo.png"], {
          ...remote,
          timeout: 120_000,
        });
        expect(added.code, `addmedia failed: ${added.stdout} ${added.stderr}`).toBe(0);

        // why: the same bytes at a worker path outside the lease's folder are not readable to the simulator.
        const outside = join(env.home, "outside.png");
        await cp(photo, outside);
        const refused = await env.cli(["simctl", "addmedia", outside], {
          ...remote,
          timeout: 120_000,
        });
        expect(refused.code, "addmedia of a worker path outside the lease's folder").not.toBe(0);

        const released = await env.cli(["release", leaseId], remote);
        expect(released.code, released.stderr).toBe(0);
      } finally {
        await rm(clientHome, { force: true, recursive: true });
      }
    },
  );
});

/**
 * why: what the probe reports when it tries a Mac service from lease A, as the website's page
 * "What the iOS sandbox covers" states it. The test fails when a measurement differs, so the page
 * and the lane cannot drift: change both together.
 */
const SHARED_SERVICE_RESULTS = {
  input: "refused",
  pasteboard: "reached",
  rendering: "refused",
} as const;

/** why: the same lookups from a simulator with no sandbox; a refusal that is the same there is not the sandbox's, and the page says so. */
const UNSANDBOXED_LOOKUPS = { input: "refused", logger: "reached", rendering: "refused" } as const;

interface Side {
  readonly agent: Agent;
  readonly data: string;
  readonly leaseId: string;
  readonly probe: string;
  readonly remote: { readonly env: Record<string, string> };
  readonly udid: string;
}

/** why: one booted simulator in a set of its own, with no sandbox, and the probe in it: the control for a lookup the sandboxed simulators are refused. The runtime and device type are the ones the sandboxed worker's own simulators use. */
async function bootPlainSimulator(
  plainSet: string,
  workerSet: string,
  probeHome: string,
): Promise<{ probe: string; udid: string }> {
  const listed = JSON.parse((await simctlInSet(workerSet, ["list", "devices", "-j"])).stdout) as {
    devices: Record<string, { deviceTypeIdentifier?: string }[]>;
  };
  const [runtime, devices] =
    Object.entries(listed.devices).find(([, rows]) => rows.length > 0) ?? [];
  const type = devices?.[0]?.deviceTypeIdentifier;
  if (runtime === undefined || type === undefined) {
    throw new Error("the worker's set holds no simulator to take a runtime and type from");
  }
  const udid = (await simctlInSet(plainSet, ["create", "plain", type, runtime])).stdout.trim();
  await simctlInSet(plainSet, ["boot", udid]);
  await simctlInSet(plainSet, ["bootstatus", udid, "-b"], { timeoutMs: 300_000 });
  const probe = await installProbe(probeHome, join(plainSet, udid, "data"));
  return { probe, udid };
}

describe.skipIf(
  process.platform !== "darwin" || process.env.SIMLOCK_E2E_AGENT_DEVICE === undefined,
)("two leases on one sandboxed worker (real simulators)", { tags: ["slow", "ios"] }, () => {
  const REVERSE_PORT = 49_331;
  const UNOPENED_PORT = 49_332;
  let env: SharedTestEnv;
  let deviceSet: string;
  let plainSet: string;
  let plain: Pick<Side, "probe" | "udid">;
  let a: Side;
  let b: Side;
  const servers: ReturnType<typeof createServer>[] = [];
  const scratch: string[] = [];

  async function listen(port: number): Promise<void> {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    servers.push(server);
  }

  async function lease(name: string, httpPort: number): Promise<Side> {
    const granted = await env.cli(["lease", "--platform", "ios", "--agent-id", name, "--detach"], {
      timeout: DEVICE_READY_MS,
    });
    expect(granted.code, `lease ${name} failed: ${granted.stdout} ${granted.stderr}`).toBe(0);
    const body = granted.json as { device: { driverDeviceId: string }; lease: { id: string } };
    const handed = await env.cli(["lease", "handover", body.lease.id], { timeout: 60_000 });
    expect(handed.code, `handover of ${name} failed: ${handed.stderr}`).toBe(0);
    const secret = (handed.json as { secret: string }).secret;
    const home = await mkdtemp(join(tmpdir(), `simlock-sandbox-${name}-`));
    scratch.push(home);
    const udid = body.device.driverDeviceId;
    const data = join(deviceSet, udid, "data");
    return {
      agent: await makeAgent(env, name, { token: { id: `handover-${name}`, secret } }),
      data,
      leaseId: body.lease.id,
      probe: await installProbe(join(home, "probe"), data),
      remote: {
        env: {
          SIMLOCK_HOME: home,
          SIMLOCK_TOKEN: secret,
          SIMLOCK_URL: `http://127.0.0.1:${String(httpPort)}`,
        },
      },
      udid,
    };
  }

  const ask = async (side: Side, ...args: string[]): Promise<string> =>
    (await simctlInSet(deviceSet, ["spawn", side.udid, side.probe, ...args])).stdout.trim();

  beforeAll(async () => {
    await sweepStaleDeviceSets();
    const pinned = await assertPinnedAgentDevice("ios");
    // why: withSharedDaemon needs the HTTP port in its config before the daemon starts, so the port is picked first, as `buildEnv` picks the adb server's; another process taking it before the daemon binds it fails this setup, and a rerun picks another.
    const httpPort = await freeLoopbackPort();
    env = await withSharedDaemon({
      configOverrides: {
        capabilities: { "agent-device": { command: pinned, enabled: true } },
        capacity: { config: { limits: { ios: { maxDevices: 2, maxRunning: 2 } } } },
        http: { enabled: true, host: "127.0.0.1", port: httpPort },
        ios: { sandbox: { enabled: true, reversePorts: [REVERSE_PORT] } },
      },
      driver: "real",
    });
    deviceSet = iosDeviceSet(env.home);
    await waitForAgentDevice(env, (await newAgentToken(env)).secret);
    a = await lease("sandbox-a", httpPort);
    b = await lease("sandbox-b", httpPort);
    plainSet = await mkdtemp(join(tmpdir(), "simlock-plain-"));
    const plainProbeHome = await mkdtemp(join(tmpdir(), "simlock-plain-probe-"));
    scratch.push(plainProbeHome);
    plain = await bootPlainSimulator(plainSet, deviceSet, plainProbeHome);
    await listen(UNOPENED_PORT);
  }, 1_200_000);

  afterAll(async () => {
    for (const server of servers) server.close();
    if (plainSet !== undefined) {
      await emptyDeviceSet(plainSet);
      await rm(plainSet, { force: true, recursive: true });
    }
    await cleanupAgents();
    if (env !== undefined) {
      await env.cli(["release", "--all", "--yes"], { timeout: 120_000 }).catch(() => undefined);
      await env.teardown();
    }
    await Promise.all(scratch.map((path) => rm(path, { force: true, recursive: true })));
  }, 600_000);

  it(
    "an app in lease A's simulator is refused the worker's home, lease B's simulator data and lease folder, an unopened loopback port, a Mac program and a Mac service, and reaches its own data, a port its lease opened with reverse and its lease folder; agent-device opens, snapshots and taps through its XCTest runner",
    { timeout: 900_000 },
    async () => {
      const marker = (side: Side) => join(side.data, "tmp", "marker");
      await writeFile(marker(a), "a");
      await writeFile(marker(b), "b");

      // why: a photo in each lease's folder, and an addmedia of it, is what makes the worker grant that simulator read access to its own folder, and no other simulator's.
      const folders = new Map<string, string>();
      const leaseFiles = join(env.dataDirectory, "lease-files");
      for (const side of [a, b]) {
        const photo = join(side.remote.env.SIMLOCK_HOME ?? "", "photo.png");
        await writeFile(photo, "not a real photo, the grant is what is read");
        const put = await env.cli(["files", "put", photo], { ...side.remote, timeout: 120_000 });
        expect(put.code, `files put failed: ${put.stdout} ${put.stderr}`).toBe(0);
        const hex = Buffer.from(side.leaseId).toString("hex");
        const folder = (await readdir(leaseFiles)).find((name) => name.startsWith(`${hex}-`));
        expect(folder, "the lease's folder on the worker").toBeDefined();
        folders.set(side.leaseId, join(leaseFiles, folder as string, "photo.png"));
        // why: the file is not an image, so addmedia may fail; the grant is made before it runs.
        await env.cli(["simctl", "addmedia", "photo.png"], { ...side.remote, timeout: 120_000 });
      }

      // why: the tunnel makes the worker listen on the port and issues lease A's simulator the grant for it.
      const tunnel = env.cliBackground([
        "--token",
        a.remote.env.SIMLOCK_TOKEN ?? "",
        "tunnel",
        "reverse",
        `${String(REVERSE_PORT)}:${String(REVERSE_PORT + 100)}`,
        "--url",
        a.remote.env.SIMLOCK_URL ?? "",
        "--lease",
        a.leaseId,
      ]);
      try {
        await tunnel.firstStdoutLine(60_000);
        const attempts: readonly {
          readonly expected: string;
          readonly label: string;
          readonly side: Side;
          readonly args: readonly string[];
        }[] = [
          { args: ["list", homedir()], expected: "refused", label: "the worker's home", side: a },
          { args: ["list", env.home], expected: "refused", label: "the simlock home", side: a },
          { args: ["read", marker(b)], expected: "refused", label: "B's data", side: a },
          { args: ["list", b.data], expected: "refused", label: "B's data folder", side: a },
          {
            args: ["read", folders.get(b.leaseId) ?? ""],
            expected: "refused",
            label: "B's lease folder",
            side: a,
          },
          {
            args: ["connect", String(UNOPENED_PORT)],
            expected: "refused",
            label: "an unopened loopback port",
            side: a,
          },
          { args: ["exec", "/usr/bin/id"], expected: "refused", label: "a Mac program", side: a },
          {
            args: ["lookup", "com.apple.system.logger"],
            expected: "refused",
            label: "a Mac service",
            side: a,
          },
          { args: ["read", marker(a)], expected: "reached", label: "its own data", side: a },
          {
            args: ["connect", String(REVERSE_PORT)],
            expected: "open",
            label: "its reverse port",
            side: a,
          },
          {
            args: ["read", folders.get(a.leaseId) ?? ""],
            expected: "reached",
            label: "its lease folder",
            side: a,
          },
          {
            args: ["connect", String(REVERSE_PORT)],
            expected: "refused",
            label: "the port lease A opened, from B",
            side: b,
          },
        ];
        for (const attempt of attempts) {
          expect(await ask(attempt.side, ...attempt.args), attempt.label).toBe(attempt.expected);
        }
      } finally {
        tunnel.kill("SIGINT");
        await tunnel.waitForExit(10_000).catch(() => undefined);
      }

      // why: agent-device falls back to its XCTest path under the sandbox, and its test runner is the one program of the worker's the profile lets run.
      ok(await a.agent.run(["open"], { timeout: 330_000 }));
      ok(await a.agent.run(["snapshot"], FIRST_SNAPSHOT));
      ok(await a.agent.run(["click", "100", "300"]));
      expect((await listLeases(env)).map((row) => row.id)).toContain(a.leaseId);
    },
  );

  it(
    "the probe in lease A's simulator tries the shared Mac services, a pasteboard written by A read by B, input sent at B and B's screen read, and each result is the one the website page states, the two lookups refused and a Mac service reached by a simulator with no sandbox too",
    { timeout: 300_000 },
    async () => {
      const written = `lease-a-${randomUUID()}`;
      await ask(a, "pb-write", written);
      const pasteboard = (await ask(b, "pb-read")) === written ? "reached" : "refused";
      const inputService = `com.apple.CoreSimulator.SimDevice.${b.udid}`;
      const renderingService = `com.apple.CoreSimulator.SimFramebuffer.${b.udid}`;
      const input = await ask(a, "lookup", inputService);
      const rendering = await ask(a, "lookup", renderingService);
      expect({ input, pasteboard, rendering }).toEqual(SHARED_SERVICE_RESULTS);

      // why: a simulator with no sandbox shows which lookups the sandbox decides: the logger name is reached there, so its refusal under the sandbox is the sandbox's; B's two names are refused there too, so they are closed with or without it.
      const askPlain = async (name: string): Promise<string> =>
        (
          await simctlInSet(plainSet, ["spawn", plain.udid, plain.probe, "lookup", name])
        ).stdout.trim();
      expect({
        input: await askPlain(inputService),
        logger: await askPlain("com.apple.system.logger"),
        rendering: await askPlain(renderingService),
      }).toEqual(UNSANDBOXED_LOOKUPS);
    },
  );
});
