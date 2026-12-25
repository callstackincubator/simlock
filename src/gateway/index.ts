/**
 * why: `src/gateway` -- the second implementation of the daemon contract (ADR 0005 §32), for a
 * daemon that owns no devices and fronts the workers connected to it.
 *
 * Boundaries (§33, enforced by `pnpm lint`): nothing here imports `src/drivers`, and
 * from `src/core`'s index only the names `.oxlintrc.json` lists -- no registry, no capacity, no lifecycle. Nothing here imports the
 * daemon: the transport-facing dispatch contract is `src/dispatch`, which is itself core-free.
 *
 * The barrel is what the daemon entrypoint assembles a gateway out of, not a mirror of every
 * module here: `WorkerRegistry`, `WorkerLink` and the aggregation functions are wired together
 * *by* `GatewayService` and `GatewayDispatcher`, so nothing outside builds one directly, and
 * their own tests import their modules.
 */
export { drainedWorkersOwner, StateDrainStore } from "./drain-store.js";
export { endedLeaseIdsOwner, MemoryEndedLeaseIds, StateEndedLeaseIds } from "./ended-lease-ids.js";
// fallow-ignore-next-line unused-type -- public port shape for anyone supplying their own store.
export type { DrainStore } from "./drain-store.js";
export {
  historyRelayCursor,
  memoryRelayCursors,
  relayCursorsOwner,
  stateRelayCursors,
} from "./relay-cursors.js";
export { isGatewayOwnEventName } from "./worker-link.js";
export { GatewayDispatcher } from "./dispatcher.js";
export { GatewayService, type GatewayServiceOptions } from "./service.js";
export type { WorkerDirectory } from "./fleet-ports.js";
// fallow-ignore-next-line unused-type -- public port shape: what a WorkerDirectory resolves a worker id to, for anyone supplying their own directory.
export type { WorkerDispatchTarget } from "./fleet-ports.js";
export { FleetLeaseCoordinator } from "./fleet-coordinator.js";
export { countedVersions, createFleetRollout, startFleetRolloutTicks } from "./fleet-rollout.js";
export { gatewayUpdateControl } from "./update-control.js";
export { FleetLeaseIndex } from "./lease-index.js";
export { REBUILD_WINDOW_MS } from "./fleet-forwarding.js";
export type { FleetLeaseEntry } from "./lease-index.js";
export { createRoutingPolicy } from "./routing.js";
// fallow-ignore-next-line unused-type -- public shape for a caller implementing its own routing policy; no current one exists outside routing.ts.
export type { RoutingPolicy, RoutingPolicyName } from "./routing.js";
export { GatewayOwnerRoutedFacts } from "./owner-routed-facts.js";
export { GatewayRelay } from "./relay.js";
export type { RelayExpects } from "./relay-answer.js";
export type { TwoWayRelay } from "./relay.js";
export type { GatewayWorkerClient } from "./worker-client.js";
export { workerProtocolRange } from "./protocol-window.js";
