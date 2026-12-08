import type { HttpDispatch } from "../../http/dispatcher-session.js";
import type { ErrorClassifier } from "../../http/errors.js";
import type { HttpMount } from "../../http/app.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ModuleLeaseUse } from "../../modules/index.js";
import { AttachedMap } from "./attached-map.js";
import { FrontMap } from "./front-map.js";
import type { IdleEndedLeases } from "./idle-ended.js";
import { createFront } from "./front.js";
import type { HostLink } from "./host-link.js";
import { RelayHostLink, type FleetPort } from "./relay-host-link.js";
import { Renewals } from "./renewals.js";

export type { FleetPort, FleetWorker } from "./relay-host-link.js";

export interface AgentDeviceFrontParts {
  readonly attached: AttachedMap;
  readonly link: HostLink;
  readonly map: FrontMap;
  readonly renewals: Renewals;
  readonly leaseUse?: ModuleLeaseUse;
  readonly idleEnded?: IdleEndedLeases;
}

export function createGatewayAgentDeviceFrontParts(
  fleet: FleetPort,
  clock: Clock,
  leaseMaxTtlMs: number,
): AgentDeviceFrontParts {
  return {
    attached: new AttachedMap(),
    link: new RelayHostLink({ clock, fleet, leaseMaxTtlMs }),
    map: new FrontMap(clock),
    renewals: new Renewals(clock),
  };
}

// why: a stop ends the gateway's sockets, so the calls that end then must send no renewal that races leasing teardown.
export function disposeAgentDeviceEdge(parts: AgentDeviceFrontParts): void {
  parts.renewals.dispose();
  parts.link.dispose?.();
}

// why: a stop refuses every dispatch, so waiting allocates' lease requests are cancelled through leasing directly, before the gateway stops; otherwise they stay open across a restart.
export async function cancelWaitingAllocates(
  parts: AgentDeviceFrontParts,
  cancel: (requesterId: string) => Promise<unknown>,
): Promise<void> {
  await Promise.allSettled(parts.map.waitingIds().map((id) => cancel(id)));
}

export function createAgentDeviceFront(
  parts: AgentDeviceFrontParts,
  deps: {
    readonly classifyError: ErrorClassifier;
    readonly dispatch: HttpDispatch;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly leaseTtlCapMs?: number;
    readonly maxRunMs: number;
  },
): HttpMount {
  return createFront({
    ...deps,
    attached: parts.attached,
    link: parts.link,
    map: parts.map,
    renewals: parts.renewals,
    ...(parts.leaseUse === undefined ? {} : { leaseUse: parts.leaseUse }),
    ...(parts.idleEnded === undefined ? {} : { idleEnded: parts.idleEnded }),
  });
}
