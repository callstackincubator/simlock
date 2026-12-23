import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { DEVICE_READY_MS, waitFor, withHttpDaemon } from "./helpers/index.js";
import { ANDROID_SDK } from "./helpers/test-android-sdk.js";

const execFileAsync = promisify(execFile);

const AGENT = "exec-lease-end";

interface Grant {
  readonly lease: { readonly id: string };
  readonly device: { readonly address?: string; readonly driverDeviceId: string };
}

async function pidsOf(pattern: string): Promise<string> {
  try {
    return (await execFileAsync("pgrep", ["-f", pattern])).stdout.trim();
  } catch (error) {
    // why: pgrep exits 1 for no match; any other failure would read as "gone".
    if ((error as { code?: unknown }).code === 1) return "";
    throw error;
  }
}

/** why: only the real tool shows that its own process ends on the signal and that the device can still be reclaimed after it. */
async function releasedMidCommand(run: {
  readonly leaseArgs: readonly string[];
  readonly tool: "adb" | "simctl";
  args(grant: Grant): readonly string[];
  pattern(grant: Grant): string;
}): Promise<void> {
  const { env, port } = await withHttpDaemon((httpPort) => ({
    configOverrides: {
      http: { enabled: true, host: "127.0.0.1", port: httpPort },
      warmPool: { learn: false },
    },
    driver: "real",
  }));
  const created = await env.cli(["token", "create", "--role", "operator"]);
  expect(created.code, created.stderr).toBe(0);
  const leased = await env.cli(["lease", ...run.leaseArgs, "--agent-id", AGENT, "--detach"], {
    timeout: DEVICE_READY_MS,
  });
  expect(leased.code, `lease failed: ${leased.stderr}`).toBe(0);
  const grant = leased.json as Grant;
  const pattern = run.pattern(grant);

  const response = await fetch(
    `http://127.0.0.1:${String(port)}/v1/leases/${grant.lease.id}/exec`,
    {
      body: JSON.stringify({ args: run.args(grant), requesterId: AGENT, tool: run.tool }),
      headers: {
        authorization: `Bearer ${(created.json as { secret: string }).secret}`,
        "content-type": "application/json",
      },
      method: "POST",
    },
  );
  expect(response.status).toBe(200);
  await waitFor(async () => (await pidsOf(pattern)) !== "", { label: "the real tool runs" });

  const released = await env.cli(["release", grant.lease.id]);
  expect(released.code, released.stderr).toBe(0);

  const body = await response.text();
  expect(body).toContain("EXEC_LEASE_ENDED");
  expect(body).toContain(`lease ${grant.lease.id} ended (explicit)`);
  expect(await pidsOf(pattern), "the tool's process is gone").toBe("");
  await waitFor(
    async () => {
      const status = await env.cli(["status", "--json"]);
      const { devices } = status.json as { devices: { driverDeviceId: string; state: string }[] };
      return devices.every(
        (device) =>
          device.driverDeviceId !== grant.device.driverDeviceId || device.state === "deleted",
      );
    },
    { interval: 1_000, label: "the released device is reclaimed", timeout: 120_000 },
  );
}

describe.skipIf(process.platform !== "darwin")(
  "a command at the end of its lease (real simctl)",
  { tags: ["slow", "ios"] },
  () => {
    it(
      "a release ends a running simctl spawn log stream with EXEC_LEASE_ENDED, leaves no simctl process of it, and the simulator is reclaimed",
      { timeout: 600_000 },
      () =>
        releasedMidCommand({
          args: (grant) => ["spawn", grant.device.driverDeviceId, "log", "stream"],
          leaseArgs: ["--platform", "ios"],
          pattern: (grant) => `simctl .*spawn ${grant.device.driverDeviceId} log stream`,
          tool: "simctl",
        }),
    );
  },
);

describe.skipIf(ANDROID_SDK === undefined)(
  "a command at the end of its lease (real adb)",
  { tags: ["slow", "android"] },
  () => {
    it(
      "a release ends a running adb shell sleep with EXEC_LEASE_ENDED, leaves no adb process of it, and the emulator is reclaimed",
      { timeout: 600_000 },
      () =>
        releasedMidCommand({
          args: () => ["shell", "sleep", "617"],
          leaseArgs: ["--platform", "android"],
          pattern: () => "adb .*shell sleep 617",
          tool: "adb",
        }),
    );
  },
);
