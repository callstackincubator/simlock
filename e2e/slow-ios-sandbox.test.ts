import { execFile } from "node:child_process";
import { readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { assertPinnedAgentDevice, withDaemon } from "./helpers/index.js";
import { iosDeviceSet, simctlInSet, sweepStaleDeviceSets } from "./helpers/ios-device-set.js";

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
});
