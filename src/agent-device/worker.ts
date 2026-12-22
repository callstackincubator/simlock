import type { Identity } from "../auth/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type {
  ModuleLeaseUse,
  ModuleRegistryView,
  WorkerContext,
  WorkerModule,
} from "../modules/index.js";
import type { AgentDeviceModuleConfig } from "./definition.js";
import { AttachedMap } from "./front/attached-map.js";
import { FrontMap } from "./front/front-map.js";
import { RoutedHostLink, type LinkStatus } from "./front/host-link.js";
import { IdleEndedLeases } from "./front/idle-ended.js";
import { Renewals } from "./front/renewals.js";
import {
  AgentDeviceSupervisor,
  type AgentDevicePlatform,
  type AgentDeviceRole,
} from "./host/agent-device-supervisor.js";
import { agentDeviceFindings, isAbsentByDefault } from "./host/availability-findings.js";
import { type AgentDeviceHealthProbe, NodeAgentDeviceHealthProbe } from "./host/health.js";
import { AttachedLeases } from "./host/attached-lease.js";
import { RunnerPrebuild } from "./host/runner-prebuild.js";
import { AgentDeviceHost } from "./host/host.js";
import { AgentDeviceLeaseEnd, ReleaseScopeRecord } from "./host/lease-end.js";
import { SupervisorAgentDeviceUpstream, type AgentDeviceUpstream } from "./host/upstream.js";
import {
  cancelWaitingAllocates,
  createAgentDeviceFront,
  disposeAgentDeviceEdge,
  type AgentDeviceFrontParts,
} from "./front/edge-parts.js";
import { ATTACH_HEADER } from "./shared/paths.js";
import { classifyCall, isRpcCall, readRpcBody } from "./shared/rpc.js";
import { untilBodyEnds } from "./front/front.js";
import { frontReplyFor, leaseEndedIdle, notAvailable } from "./shared/replies.js";

interface AgentDeviceEdgeParts extends AgentDeviceFrontParts {
  readonly leaseUse: ModuleLeaseUse;
  readonly idleEnded: IdleEndedLeases;
  readonly link: RoutedHostLink;
  // why: one participant per daemon; for each ended lease only the one whose record holds its scope sends a release.
  readonly leaseEnds: readonly AgentDeviceLeaseEnd[];
}

function createAgentDeviceEdgeParts(
  upstream: AgentDeviceUpstream,
  phoneUpstream: AgentDeviceUpstream,
  clock: Clock,
  platforms: readonly AgentDevicePlatform[],
  registry: ModuleRegistryView,
  filesystem: Filesystem,
  home: string,
  leaseUse: ModuleLeaseUse,
  leaseMaxTtlMs: number,
): AgentDeviceEdgeParts {
  const simulatorRecord = new ReleaseScopeRecord();
  const phoneRecord = new ReleaseScopeRecord();
  const simulatorAttached = new AttachedLeases(upstream, clock, simulatorRecord);
  const phoneAttached = new AttachedLeases(phoneUpstream, clock, phoneRecord);
  return {
    attached: new AttachedMap(),
    leaseEnds: [
      new AgentDeviceLeaseEnd(
        upstream,
        simulatorRecord,
        { directory: `${home}/agent-device/sessions`, filesystem },
        simulatorAttached,
      ),
      new AgentDeviceLeaseEnd(
        phoneUpstream,
        phoneRecord,
        { directory: `${home}/agent-device-phones/sessions`, filesystem },
        phoneAttached,
      ),
    ],
    link: new RoutedHostLink(
      {
        phones: new AgentDeviceHost(phoneUpstream, platforms, phoneRecord, phoneAttached),
        simulators: new AgentDeviceHost(upstream, platforms, simulatorRecord, simulatorAttached),
      },
      registry,
    ),
    idleEnded: new IdleEndedLeases(clock, leaseMaxTtlMs),
    leaseUse,
    map: new FrontMap(clock),
    renewals: new Renewals(clock),
  };
}

// why: a relayed request's tenant is the gateway's prefixed principal, which the host treats as the requester, so the worker's own tokens never share a session with it.
function agentDeviceRelayTarget(
  parts: AgentDeviceEdgeParts,
): (request: Request, tenant: string, leaseId: string | undefined) => Promise<Response> {
  return async (request, tenant, leaseId) => {
    // why: a handed-over lease's call names the worker's lease in this header, and the daemon it runs on is the one that lease's device needs, not always the simulator daemon.
    const relayed: Identity = {
      principal: tenant,
      name: tenant,
      role: "agent",
      via: "relay",
      ambient: false,
    };
    const attached = request.headers.get(ATTACH_HEADER);
    const status = await parts.link.status(attached ?? leaseId, relayed, attached !== null);
    if (status.state === "unavailable") {
      return frontReplyFor(request, notAvailable(status.reason, status.retriable));
    }
    const held = attached ?? leaseId;
    const acts = held !== undefined && (await isCommandOnLease(request));
    if (acts && parts.idleEnded.has(held)) return frontReplyFor(request, leaseEndedIdle());
    const endUse = acts ? parts.leaseUse.hold(held) : () => undefined;
    let response: Response;
    try {
      response = await parts.link.forward(request, relayed, leaseId);
    } catch (error) {
      endUse();
      throw error;
    }
    return untilBodyEnds(response, endUse);
  };
}

// why: a relayed call is classified as the front classifies a local one, since the worker runs no front rules for it: only a command on a lease acts on the device.
async function isCommandOnLease(request: Request): Promise<boolean> {
  if (!isRpcCall(request)) return false;
  const read = await readRpcBody(request.clone());
  return read.kind === "request" && classifyCall(read.method, read.params) === "command";
}

function agentDeviceCapabilitySource(
  parts: AgentDeviceEdgeParts,
  absent: () => boolean,
): {
  readonly name: string;
  readonly read: () => Promise<{
    readonly state: "available" | "unavailable" | "off";
    readonly reason?: string;
  }>;
} {
  return {
    name: "agent-device",
    read: async () => {
      if (absent()) return { state: "off" };
      // why: a status read without a lease id is never "unreachable"; only a lease has a worker to reach.
      const status = (await parts.link.status()) as Exclude<LinkStatus, { state: "unreachable" }>;
      return status.state === "running"
        ? { state: "available" }
        : { reason: status.reason, state: "unavailable" };
    },
  };
}

export interface AgentDeviceFakes {
  readonly upstream?: AgentDeviceUpstream;
  readonly phoneUpstream?: AgentDeviceUpstream;
  readonly health?: AgentDeviceHealthProbe;
  readonly runnerPrebuild?: { run(): Promise<void>; stop(): Promise<void> };
}

/** why: the fakes are a test seam; without them the worker uses agent-device's real upstream and health probe. */
export function createWorkerWith(
  fakes: AgentDeviceFakes,
): (ctx: WorkerContext<AgentDeviceModuleConfig>) => WorkerModule {
  return (ctx) => {
    const supervise = (role: AgentDeviceRole) =>
      new AgentDeviceSupervisor({
        ...(ctx.config.home === undefined ? {} : { agentDeviceHome: ctx.config.home }),
        baseEnvironment: ctx.environment,
        clock: ctx.clock,
        config: ctx.config,
        driverEnvironment: ctx.leaseEnvironment,
        filesystem: ctx.filesystem,
        healthProbe: fakes.health ?? new NodeAgentDeviceHealthProbe(),
        home: ctx.dataDirectory,
        ...(ctx.config.ios === undefined ? {} : { ios: ctx.config.ios }),
        ...(ctx.config.iosRunnerIdleStopMs === undefined
          ? {}
          : { iosRunnerIdleStopMs: ctx.config.iosRunnerIdleStopMs }),
        leaseMaxTtlMs: ctx.daemonConfig.lease.maxTtlMs,
        logger: ctx.logger,
        nodePath: ctx.nodePath,
        nodeVersion: ctx.nodeVersion,
        hostPlatform: ctx.hostPlatform,
        platforms: ctx.platforms,
        processRunner: ctx.processRunner,
        processSupervisor: ctx.processSupervisor,
        role,
        tcpProbe: ctx.tcpProbe,
      });
    const supervisor = supervise("simulators");
    const prebuild =
      fakes.runnerPrebuild ??
      new RunnerPrebuild({
        baseEnvironment: ctx.environment,
        clock: ctx.clock,
        config: ctx.config,
        filesystem: ctx.filesystem,
        home: ctx.dataDirectory,
        hostPlatform: ctx.hostPlatform,
        logger: ctx.logger,
        nodePath: ctx.nodePath,
        platforms: ctx.platforms,
        processRunner: ctx.processRunner,
        supervisor,
      });
    const phoneSupervisor = supervise("phones");
    const parts = createAgentDeviceEdgeParts(
      fakes.upstream ?? new SupervisorAgentDeviceUpstream(supervisor),
      fakes.phoneUpstream ?? new SupervisorAgentDeviceUpstream(phoneSupervisor),
      ctx.clock,
      ctx.platforms,
      ctx.registry,
      ctx.filesystem,
      ctx.dataDirectory,
      ctx.leaseUse,
      ctx.daemonConfig.lease.maxTtlMs,
    );
    return {
      capability: agentDeviceCapabilitySource(parts, () =>
        isAbsentByDefault(supervisor.availability(), ctx.enabledByDefault),
      ),
      findings: () =>
        [
          ...agentDeviceFindings(supervisor.availability(), "simulators", ctx.enabledByDefault),
          ...agentDeviceFindings(phoneSupervisor.availability(), "phones", ctx.enabledByDefault),
        ].map(({ message, remedy }) => ({ message, remedy })),
      hooks: {
        // why: not awaited, since simlock's start never waits for agent-device, and a daemon that lost the socket race never gets here, so it reaps nothing.
        afterSocketClaimed: () => {
          if (fakes.upstream === undefined) {
            void supervisor.start().then(() => {
              void prebuild.run();
              return phoneSupervisor.start();
            });
          }
        },
        beforeDeviceReclaim: async (ended, signal) => {
          if (ended.reason === "idle") parts.idleEnded.add(ended.leaseId);
          try {
            await Promise.all(parts.leaseEnds.map((end) => end.leaseEnded(ended, signal)));
          } finally {
            parts.link.forget(ended.leaseId, ended.grantedAt);
            parts.attached.forget(ended.leaseId, ended.grantedAt);
          }
        },
        beforeDrain: async () => {
          disposeAgentDeviceEdge(parts);
          await cancelWaitingAllocates(parts, (id) => ctx.cancelPending(id));
        },
        // why: before the drivers: the Android driver stops simlock's adb server, which this daemon's agent-device uses, and a client that finds no server forks its own.
        beforeDriversDispose: async () => {
          await Promise.all([supervisor.stop(), phoneSupervisor.stop(), prebuild.stop()]);
        },
      },
      mount: (deps) => {
        const front = createAgentDeviceFront(parts, {
          clock: ctx.clock,
          dispatch: deps.dispatch,
          readError: deps.readError,
          sessionOf: deps.sessionOf,
          logger: ctx.logger,
          maxRunMs: ctx.daemonConfig.lease.maxTtlMs,
          ...(ctx.config.leaseTtlCapMs === undefined
            ? {}
            : { leaseTtlCapMs: ctx.config.leaseTtlCapMs }),
        });
        return (request, identity) => front.handle(request, identity as Identity);
      },
      relayTarget: agentDeviceRelayTarget(parts),
    };
  };
}

export const createWorker = createWorkerWith({});
