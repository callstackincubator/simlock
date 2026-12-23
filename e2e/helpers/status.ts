import type { TestEnv } from "./env.js";
import { waitFor } from "./wait.js";

interface DeviceRecord {
  readonly id: string;
  readonly driverDeviceId: string;
  readonly state: string;
  readonly [key: string]: unknown;
}

interface LeaseRecord {
  readonly id: string;
  readonly requesterId: string;
  readonly [key: string]: unknown;
}

async function listDevices(env: TestEnv): Promise<DeviceRecord[]> {
  const result = await env.cli(["list", "--devices"]);
  if (result.code !== 0) throw new Error(`simlock list --devices failed: ${result.stderr}`);
  return result.json as DeviceRecord[];
}

async function listLeases(env: TestEnv): Promise<LeaseRecord[]> {
  const result = await env.cli(["list", "--leases"]);
  if (result.code !== 0) throw new Error(`simlock list --leases failed: ${result.stderr}`);
  return result.json as LeaseRecord[];
}

export async function waitForDeviceState(
  env: TestEnv,
  driverDeviceId: string,
  state: string,
  options: { readonly timeout?: number } = {},
): Promise<void> {
  let devices: DeviceRecord[] = [];
  await waitFor(
    async () => {
      devices = await listDevices(env);
      return devices.some(
        (device) => device.driverDeviceId === driverDeviceId && device.state === state,
      );
    },
    {
      timeout: options.timeout ?? 30_000,
      label: () =>
        `device ${driverDeviceId} reaches state ${state}, last saw [${devices
          .map((device) => `${device.driverDeviceId} ${device.state}`)
          .join(", ")}]`,
    },
  );
}

export async function waitForLeaseCount(
  env: TestEnv,
  count: number,
  options: { readonly timeout?: number } = {},
): Promise<LeaseRecord[]> {
  let leases: LeaseRecord[] = [];
  await waitFor(
    async () => {
      leases = await listLeases(env);
      return leases.length === count;
    },
    {
      timeout: options.timeout ?? 30_000,
      label: () =>
        `lease count reaches ${count}, last saw [${leases
          .map((lease) => `${lease.id} of ${lease.requesterId}`)
          .join(", ")}]`,
    },
  );
  return leases;
}

/** why: the fake driver forgets its devices with the process, and a restarted daemon keeps a lease only while its device runs, so the next daemon is told this one still does. */
export function runningAfterRestart(env: TestEnv, driverDeviceId: string): Promise<void> {
  return env.driverScript.merge({
    ios: { managedReality: { devices: [{ deviceId: driverDeviceId, runState: "running" }] } },
  });
}
