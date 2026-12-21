import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { waitFor, withDaemon, type TestEnv } from "./helpers/index.js";

interface LogLine {
  readonly level: string;
  readonly module: string;
  readonly message: string;
  readonly fields?: Record<string, unknown>;
}

async function logLines(env: TestEnv): Promise<LogLine[]> {
  const text = await readFile(env.logPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LogLine);
}

const IOS = { ios: { knownModels: ["iPhone 16"], availableOsVersions: ["18.4"] } };

async function leaseDetached(env: TestEnv): Promise<string> {
  const lease = await env.cli([
    "lease",
    "--platform",
    "ios",
    "--device",
    "iPhone 16",
    "--os",
    "18.4",
    "--detach",
  ]);
  expect(lease.code, lease.stderr).toBe(0);
  return (lease.json as { lease: { id: string } }).lease.id;
}

describe("daemon.log", () => {
  it("a scripted boot failure leaves a line naming the device and the driver's error text", async () => {
    const env = await withDaemon();
    await env.driverScript.set({
      ios: {
        ...IOS.ios,
        failures: { makeReady: { type: "generic", message: "scripted boot failure 7f3a" } },
      },
    });

    const lease = await env.cli([
      "lease",
      "--platform",
      "ios",
      "--device",
      "iPhone 16",
      "--os",
      "18.4",
      "--detach",
    ]);
    expect(lease.code).not.toBe(0);

    const failures = (await logLines(env)).filter((line) =>
      String(line.fields?.error ?? "").includes("scripted boot failure 7f3a"),
    );
    expect(failures).toContainEqual(
      expect.objectContaining({
        level: "warn",
        fields: expect.objectContaining({ deviceId: expect.any(String), step: "boot" }),
      }),
    );
  });

  it("simlock daemon logs --follow prints the operation line of a lease made after it started", async () => {
    const env = await withDaemon({ agentId: "follow-agent" });
    await env.driverScript.set(IOS);
    const follower = env.cliBackground(["daemon", "logs", "--follow"]);
    await waitFor(() => follower.stdoutSoFar().includes("Daemon started"), {
      label: "the follower printed the existing tail",
    });
    expect(follower.stdoutSoFar()).not.toContain('"operation":"lease.request"');

    const leaseId = await leaseDetached(env);

    await waitFor(() => follower.stdoutSoFar().includes('"operation":"lease.request"'), {
      label: () => `the lease.request line, follower printed:\n${follower.stdoutSoFar()}`,
    });
    follower.kill("SIGINT");
    expect((await follower.waitForExit(10_000)).code).toBe(0);
    await env.cli(["release", leaseId]);
  });

  it("simlock daemon logs --follow keeps printing lines written after the log rotates", async () => {
    const env = await withDaemon({ configOverrides: { log: { rotateBytes: 1_500 } } });
    await env.driverScript.set(IOS);
    const follower = env.cliBackground(["daemon", "logs", "--follow"]);
    await waitFor(() => follower.stdoutSoFar().includes("Daemon started"), {
      label: "the follower printed the existing tail",
    });

    // why: Each cycle writes about 1 kB, so five of them rotate the log several times. A cycle waits
    // for the follower before the next one: only one rotated generation is kept, so a second
    // rotation inside one poll would delete lines before any reader could see them.
    let lastLeaseId = "";
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const leaseId = await leaseDetached(env);
      lastLeaseId = leaseId;
      expect((await env.cli(["release", leaseId])).code).toBe(0);
      await waitFor(() => follower.stdoutSoFar().includes(`"leaseId":"${leaseId}"`), {
        label: () => `release line ${cycle}, follower printed:\n${follower.stdoutSoFar()}`,
      });
    }

    await expect(readFile(`${env.logPath}.1`, "utf8")).resolves.not.toBe("");
    const current = await readFile(env.logPath, "utf8");
    expect(current).toContain(`"leaseId":"${lastLeaseId}"`);
    follower.kill("SIGINT");
    expect((await follower.waitForExit(10_000)).code).toBe(0);
  });
});
