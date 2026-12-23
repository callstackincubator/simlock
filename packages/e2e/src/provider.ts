import { randomBytes } from "node:crypto";

import type {
  DeviceLease,
  DeviceProvider,
  DeviceReleaseContext,
  DeviceRequest,
} from "@e2e-dev/mobile";
import type { createAgentDeviceClient, LeaseScopedOptions } from "agent-device";

import type { ProviderOptions } from "./options.js";
import { DeviceSetupFailed, installAll, limiter, type Installation } from "./install.js";
import { messageOf, withoutFinalStop } from "./errors.js";
import { createExec, requestBase } from "./exec.js";
import { allocateQueued } from "./queue.js";
import { untilAborted } from "./pause.js";
import { startRenewal } from "./renew.js";

type AgentDeviceClientFactory = typeof createAgentDeviceClient;
type Client = ReturnType<AgentDeviceClientFactory>;
type Lease = Awaited<ReturnType<Client["leases"]["allocate"]>>;
type ClientConfig = NonNullable<Parameters<AgentDeviceClientFactory>[0]>;

// why: the agent-device client wants a tenant; simlock overwrites it with one made from the token and the lease.
const TENANT = "simlock-e2e";

function wantedDevice(options: ProviderOptions) {
  return {
    platform: options.platform,
    target: "mobile" as const,
    device: options.device,
    ttlMs: options.ttlMs,
    retainOnClose: true,
    ...(options.osVersion === undefined ? {} : { osVersion: options.osVersion }),
    ...(options.imageTag === undefined ? {} : { imageTag: options.imageTag }),
    ...(options.deviceMode === undefined ? {} : { deviceMode: options.deviceMode }),
    ...(options.deviceBaseline === undefined ? {} : { deviceBaseline: options.deviceBaseline }),
  };
}

function deviceOf(lease: Lease): string {
  const deviceId = lease.deviceKey?.split(":").pop();
  if (deviceId === undefined || deviceId === "") {
    throw new Error(`simlock: lease ${lease.leaseId} names no device`);
  }
  return deviceId;
}

function scopeOf(lease: Lease, runId: string, sentClientId: string) {
  return {
    tenant: lease.tenantId,
    runId,
    leaseId: lease.leaseId,
    leaseBackend: lease.backend,
    leaseProvider: "proxy",
    clientId: lease.clientId ?? sentClientId,
    ...(lease.deviceKey === undefined ? {} : { deviceKey: lease.deviceKey }),
  } satisfies LeaseScopedOptions;
}

async function runSetup(
  options: ProviderOptions,
  request: DeviceRequest,
  leaseId: string,
  deviceId: string,
): Promise<void> {
  if (options.setup === undefined) return;
  request.signal.throwIfAborted();
  const started = Date.now();
  try {
    await untilAborted(
      Promise.resolve(
        options.setup({
          platform: options.platform,
          deviceId,
          leaseId,
          app: request.app,
          signal: request.signal,
          log: request.log,
          exec: createExec({
            url: options.url,
            token: options.token,
            leaseId,
            tool: options.platform === "ios" ? "simctl" : "adb",
            signal: request.signal,
          }),
        }),
      ),
      request.signal,
    );
  } catch (error) {
    if (request.signal.aborted) throw error;
    throw new DeviceSetupFailed(messageOf(error), deviceId, error, "setup");
  }
  request.log(`simlock: setup done in ${String(Date.now() - started)} ms`);
}

export function createProvider(
  options: ProviderOptions,
  loadClient: () => Promise<AgentDeviceClientFactory>,
): DeviceProvider {
  const daemonBaseUrl = `${requestBase(options.url)}/v1/agent-device`;
  const leaseBackend = `${options.platform}-instance` as const;
  const withinLimit = limiter(options.installConcurrency);
  const held = new Map<string, { stop: () => void; scope: LeaseScopedOptions }>();

  const client = async (session: string, scope?: ClientConfig): Promise<Client> => {
    let factory: AgentDeviceClientFactory;
    try {
      factory = await loadClient();
    } catch {
      throw new Error("simlock: the agent-device package is not installed; add it to your project");
    }
    return factory({ daemonBaseUrl, daemonAuthToken: options.token, session, ...scope });
  };

  async function leaseOnce(
    request: DeviceRequest,
    attempt: number,
    deadline: number,
  ): Promise<DeviceLease> {
    const session = `e2e-${request.runId.slice(0, 12)}-${String(request.slot)}${attempt === 0 ? "" : `-r${String(attempt)}`}`;
    const started = Date.now();
    const clientId = randomBytes(8).toString("hex");
    const farm = await client(session);
    const runId = options.runId ?? request.runId;
    const scope = (leaseId: string) => ({
      tenant: TENANT,
      runId,
      leaseId,
      clientId,
      leaseBackend,
      leaseProvider: "proxy" as const,
    });
    const lease = await allocateQueued({
      platform: options.platform,
      queueMs: options.queueMs,
      deadline,
      signal: request.signal,
      log: request.log,
      release: (leaseId) => farm.leases.release(scope(leaseId)),
      allocate: (leaseId, signal) =>
        farm.leases.allocate({
          ...scope(leaseId),
          ...wantedDevice(options),
          signal,
        }),
    });
    let stopRenewing = (): void => undefined;
    try {
      const deviceId = deviceOf(lease);
      request.log(
        `simlock: lease ${lease.leaseId} granted in ${String(Date.now() - started)} ms (${options.device} ${deviceId})`,
      );
      const leased = scopeOf(lease, runId, clientId);
      const granted: DeviceLease = {
        id: lease.leaseId,
        daemon: { baseUrl: daemonBaseUrl, authToken: options.token },
        client: leased,
        deviceId,
      };
      stopRenewing = startRenewal({
        leaseId: lease.leaseId,
        ttlMs: options.ttlMs,
        log: request.log,
        renew: () => farm.leases.heartbeat({ ...leased, ttlMs: options.ttlMs }),
      });
      const on: Installation = {
        apps: (await client(session, leased)).apps,
        platform: options.platform,
        deviceId,
        limit: withinLimit,
        signal: request.signal,
        log: request.log,
      };
      await installAll(on, request, options.extraApps);
      await runSetup(options, request, lease.leaseId, deviceId);
      held.set(lease.leaseId, { stop: stopRenewing, scope: leased });
      return request.appPath !== undefined && request.app !== undefined
        ? { ...granted, installedApp: request.app }
        : granted;
    } catch (error) {
      stopRenewing();
      await farm.leases
        .release({ ...scope(lease.leaseId), clientId: lease.clientId ?? clientId })
        .catch(() => undefined);
      throw error;
    }
  }

  async function acquire(request: DeviceRequest): Promise<DeviceLease> {
    if (request.platform !== options.platform) {
      throw new Error(
        `simlockDevices leases ${options.platform} devices; the target asked for ${request.platform}`,
      );
    }
    // why: queueMs bounds the whole acquire, so a swap to another device keeps the first ask's deadline.
    const deadline = Date.now() + options.queueMs;
    try {
      return await leaseOnce(request, 0, deadline);
    } catch (first) {
      if (!(first instanceof DeviceSetupFailed)) throw first;
      request.log(
        `simlock: ${first.step} on ${first.deviceId} failed (${first.message}); leasing another device`,
      );
      try {
        return await leaseOnce(request, 1, deadline);
      } catch (second) {
        if (!(second instanceof DeviceSetupFailed)) throw second;
        throw new Error(`simlock: could not set up a device after 2 tries: ${second.message}`, {
          cause: second,
        });
      }
    }
  }

  async function release(lease: DeviceLease, context: DeviceReleaseContext): Promise<void> {
    const entry = held.get(lease.id);
    if (entry === undefined) return;
    entry.stop();
    held.delete(lease.id);
    try {
      const farm = await client(`release-${lease.id.slice(0, 8)}`);
      await farm.leases.release({ ...entry.scope, signal: context.signal });
    } catch (error) {
      context.log(
        `simlock: releasing lease ${lease.id} failed: ${withoutFinalStop(messageOf(error))}; it runs out by itself`,
      );
    }
  }

  return { name: "simlock", acquire, release };
}
