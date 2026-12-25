import type { z } from "zod";

import type { AnySimlockError } from "../contract/errors/index.js";
import type { Role } from "../contract/index.js";
import type { OperationName, OPERATIONS } from "../contract/operations/index.js";
import type { LinkChannel } from "../link/index.js";
import type { CallHooks } from "./wire.js";
import type {
  AlertsTestInput,
  AlertsTestOutput,
  BaselineListOutput,
  BaselineRemoveInput,
  BaselineRemoveOutput,
  BaselineSaveInput,
  BaselineSaveOutput,
  CatalogGetInput,
  CatalogGetOutput,
  CleanupRunInput,
  CleanupRunOutput,
  ComponentInstallInput,
  ComponentInstallOutput,
  ComponentAvailableInput,
  ComponentAvailableOutput,
  ComponentListInput,
  ComponentListOutput,
  ComponentRemoveInput,
  ComponentRemoveOutput,
  ConfigGetInput,
  DaemonRestartOutput,
  DaemonStopOutput,
  DaemonUpdateInput,
  DaemonUpdateOutput,
  UpdateStatusOutput,
  DeviceAddInput,
  DeviceAddOutput,
  DeviceAttachedOutput,
  DeviceRecoveredPush,
  DeviceRemoveInput,
  DeviceRemoveOutput,
  DeviceTagInput,
  DeviceTagOutput,
  DeviceUnhealthyPush,
  DoctorReport,
  DoctorRunInput,
  DriverPassthroughInput,
  EventPush,
  EventsReplayInput,
  EventsReplayOutput,
  ExecInput,
  ExecOptions,
  ExecOutput,
  IdentityOutput,
  InstallComponentOnWorkersOptions,
  InstallComponentOptions,
  MakeSeedOptions,
  SeedMakeInput,
  SeedMakeOutput,
  LeaseCancelInput,
  LeaseCancelOutput,
  LeaseGrant,
  LeaseListOutput,
  LeaseLostPush,
  LeaseRecord,
  LeaseReleaseAllOutput,
  LeaseReleaseInput,
  LeaseReleaseOutput,
  LeaseReleaseRunInput,
  LeaseReleaseRunOutput,
  LeaseHandoverInput,
  LeaseHandoverOutput,
  LeaseRenewInput,
  LeaseRequestInput,
  ListGetInput,
  ListGetOutput,
  NukeReport,
  NukeRunInput,
  PassthroughCommand,
  RequestLeaseOptions,
  RotateInput,
  RotateOutput,
  SimlockConfig,
  SimlockSettings,
  SettingsSetInput,
  SettingsSetOutput,
  StatusGetOutput,
  TokenCreateInput,
  TokenCreateOutput,
  TokenListOutput,
  TokenRevokeInput,
  TokenRevokeOutput,
  UsageGetInput,
  UsageGetOutput,
  WarmForgetInput,
  WarmForgetOutput,
  WorkerDrainInput,
  WorkerDrainOutput,
  WorkerInstallComponentInput,
  WorkerInstallComponentOutput,
  WorkerListOutput,
  WorkerRemoveOutput,
  WorkerUndrainOutput,
  WorkerUpdateInput,
  WorkerUpdateOutput,
} from "./types.js";

/** The full agent-visible method surface (ADR §3's operation matrix, `agent` rows) plus the
 * pushes and lifecycle every frontend needs. `simlock/admin`'s `SimlockAdminClient` extends
 * this with the `admin` rows. */
export interface SimlockClient {
  readonly principal: string;
  readonly role: Role;
  readonly daemonVersion: string;

  getCatalog(input?: CatalogGetInput): Promise<CatalogGetOutput>;
  getStatus(): Promise<StatusGetOutput>;
  identity(): Promise<IdentityOutput>;
  listComponents(input?: ComponentListInput): Promise<ComponentListOutput>;
  requestLease(input: LeaseRequestInput, options?: RequestLeaseOptions): Promise<LeaseGrant>;
  cancelLease(input?: LeaseCancelInput): Promise<LeaseCancelOutput>;
  renewLease(input: LeaseRenewInput): Promise<LeaseRecord>;
  handoverLease(input: LeaseHandoverInput): Promise<LeaseHandoverOutput>;
  releaseLease(input: LeaseReleaseInput): Promise<LeaseReleaseOutput>;
  releaseRunLeases(input: LeaseReleaseRunInput): Promise<LeaseReleaseRunOutput>;
  listLeases(): Promise<LeaseListOutput>;
  runDoctor(input?: DoctorRunInput): Promise<DoctorReport>;
  /** why: Resolves the scoped command behind `simlock simctl` / `simlock adb` (ADR 0001, decision
   * 7). Resolution only -- the caller is the process with a terminal, so it runs it. */
  resolvePassthrough(input: DriverPassthroughInput): Promise<PassthroughCommand>;
  /**
   * why: runs `simctl`, `adb` or `devicectl` **on the daemon's machine** against a device this
   * client's principal leases, streaming the output to `options.onOutput` as it arrives and resolving with the
   * command's exit code (ADR 0005 §19a). The counterpart to `resolvePassthrough`: that one
   * hands back a command line for a caller sharing the machine, this one is for a caller that
   * does not. `stdin` is written once and closed -- there is no pseudo-terminal, so
   * line-oriented commands work and full-screen ones do not (§19c).
   */
  exec(
    input: ExecInput & { readonly output: "bytes" },
    options?: ExecOptions<Uint8Array>,
  ): Promise<ExecOutput>;
  exec(input: ExecInput & { readonly output?: "text" }, options?: ExecOptions): Promise<ExecOutput>;
  exec(input: ExecInput, options?: ExecOptions<string | Uint8Array>): Promise<ExecOutput>;
  /**
   * why: turns the lease's iOS phone or tablet simulator (not a foldable) to `orientation`, whether or not the daemon's input module is on. `requesterId` is for an operator that acts for the lease's requester, as `exec`'s is.
   */
  rotate(
    leaseId: string,
    orientation: RotateInput["orientation"],
    options?: { readonly requesterId?: string },
  ): Promise<RotateOutput>;

  /**
   * why: Reports a lease the *daemon* ended -- an expiry, an operator release, an unrecoverable
   * device. ADR 0004 §3 narrows ADR 0003 §10 here: a dead connection is not a dead lease, so
   * this no longer fires with a synthesized `daemon-connection-lost` when the socket dies. The
   * leases this client held are still granted and still counting down; `onConnectionLost` is
   * what reports the connection, and reconnecting and renewing is the frontend's call.
   */
  onLeaseLost(listener: (push: LeaseLostPush) => void): () => void;
  onDeviceUnhealthy(listener: (push: DeviceUnhealthyPush) => void): () => void;
  onDeviceRecovered(listener: (push: DeviceRecoveredPush) => void): () => void;
  /** why: Fires exactly once, when the connection dies for any reason (including a deliberate
   * `close()`). Every in-flight call has already rejected `DAEMON_CONNECTION_LOST` by the time
   * this listener runs. Any lease this client was holding is still alive on the daemon. */
  onConnectionLost(listener: (error: AnySimlockError) => void): () => void;

  close(): Promise<void>;
}

/** `simlock/admin`'s extension: the `admin` rows of ADR §3's matrix. */
export interface SimlockAdminClient extends SimlockClient {
  releaseAllLeases(): Promise<LeaseReleaseAllOutput>;
  list(input?: ListGetInput): Promise<ListGetOutput>;
  runCleanup(input?: CleanupRunInput): Promise<CleanupRunOutput>;
  runNuke(input?: NukeRunInput): Promise<NukeReport>;
  forgetWarmKind(input: WarmForgetInput): Promise<WarmForgetOutput>;
  getConfig(input?: ConfigGetInput): Promise<SimlockConfig>;
  /** why: ADR 0099 §2: every setting of the daemon, its secrets only as set or not. */
  getSettings(): Promise<SimlockSettings>;
  /** why: ADR 0099 §2: one write of one or more dotted keys; `unset` removes a key, so its default holds again. */
  setSettings(input: SettingsSetInput): Promise<SettingsSetOutput>;
  /** why: ADR §6's frozen exception: accepted by the daemon at any protocol version it has ever
   * spoken, even before `hello`/role resolve. Exposed here rather than on the base client
   * purely as an API-surface choice matching the ADR's operation matrix (the daemon itself
   * does not gate this operation by role at all -- see the caveat in the PR report). */
  stopDaemon(): Promise<DaemonStopOutput>;
  /** why: ADR 0099 §6: the daemon hands the restart to the updater, which stops it and starts it again with no install; the answer comes once the updater is launched. */
  restartDaemon(): Promise<DaemonRestartOutput>;
  updateDaemon(input?: DaemonUpdateInput): Promise<DaemonUpdateOutput>;
  /** why: ADR 0125 §11: what the automatic update and, on a gateway, its rollout are doing. */
  updateStatus(): Promise<UpdateStatusOutput>;
  /** why: stops the automatic update from starting anything new and releases a gateway's holds; answers `updateStatus`'s answer. */
  pauseUpdates(): Promise<UpdateStatusOutput>;
  /** why: clears a halt, a pause and a failed release, with `update.auto` off too; answers `updateStatus`'s answer. */
  resumeUpdates(): Promise<UpdateStatusOutput>;
  /** why: lets the automatic update start outside its window until nothing more may start; answers `updateStatus`'s answer. */
  updateNow(): Promise<UpdateStatusOutput>;
  replayEvents(input?: EventsReplayInput): Promise<EventsReplayOutput>;
  usage(window: UsageGetInput): Promise<UsageGetOutput>;
  subscribeEvents(listener: (event: EventPush) => void): Promise<() => Promise<void>>;
  createToken(input: TokenCreateInput): Promise<TokenCreateOutput>;
  listTokens(): Promise<TokenListOutput>;
  revokeToken(input: TokenRevokeInput): Promise<TokenRevokeOutput>;

  /** why: ADR 0005 §23. A worker lists itself as its only worker; `removeWorker` and `updateWorker` (a gateway updating one of its
   * workers, ADR 0042 §2) reject on a worker with `UNSUPPORTED_IN_WORKER_MODE` (ADR 0012); so do `drainWorker` and `undrainWorker`, except from the uplink session of the worker's own gateway (ADR 0122). */
  listWorkers(): Promise<WorkerListOutput>;
  drainWorker(input: WorkerDrainInput): Promise<WorkerDrainOutput>;
  undrainWorker(input: WorkerDrainInput): Promise<WorkerUndrainOutput>;
  removeWorker(input: WorkerDrainInput): Promise<WorkerRemoveOutput>;
  updateWorker(input: WorkerUpdateInput): Promise<WorkerUpdateOutput>;

  /**
   * why: ADR 0035 §1: asks a gateway to post one sample message to the named alert destination, once.
   * Rejects with `ALERT_SEND_FAILED` when the receiver does not take it, `UNKNOWN_ALERT_DESTINATION`
   * for a name the gateway has not configured, and on a worker with `UNSUPPORTED_IN_WORKER_MODE`.
   */
  testAlertDestination(input: AlertsTestInput): Promise<AlertsTestOutput>;

  installComponent(
    input: ComponentInstallInput,
    options?: InstallComponentOptions,
  ): Promise<ComponentInstallOutput>;

  /**
   * why: ADR 0090 §4: makes a kind's seed and settles it, on a worker. Resolves with the settled seed, or
   * `already-settled`; `options.onProgress` hears each stage with the seed's kind. Refused with
   * `SEED_SETTLE_FAILED` when the make or the settle fails or 60 minutes pass; a gateway refuses it.
   */
  makeSeed(input: SeedMakeInput, options?: MakeSeedOptions): Promise<SeedMakeOutput>;

  installComponentOnWorkers(
    input: WorkerInstallComponentInput,
    options?: InstallComponentOnWorkersOptions,
  ): Promise<WorkerInstallComponentOutput>;

  /**
   * why: ADR 0148: what an install could fetch on this worker now, with sizes and the room on its disk. It reads the
   * vendors' lists, so it can take several seconds; a gateway refuses it.
   */
  listAvailableComponents(input?: ComponentAvailableInput): Promise<ComponentAvailableOutput>;

  removeComponent(input: ComponentRemoveInput): Promise<ComponentRemoveOutput>;

  /** why: ADR 0061 §4: ends the held lease and keeps its device as a named baseline; admin only. */
  saveBaseline(input: BaselineSaveInput): Promise<BaselineSaveOutput>;

  /** why: the newest version of each baseline on the worker, with its stale reason. */
  listBaselines(): Promise<BaselineListOutput>;

  /** why: deletes every version of a baseline and the idle devices made from it; refused while a lease uses it. */
  removeBaseline(input: BaselineRemoveInput): Promise<BaselineRemoveOutput>;

  addDevice(input: DeviceAddInput): Promise<DeviceAddOutput>;

  /** why: ADR 0095 §1: the phones plugged into this worker that Simlock has no live record of; a platform it could not read is under `unreadable`. */
  listAttachedPhones(): Promise<DeviceAttachedOutput>;

  removeDevice(input: DeviceRemoveInput): Promise<DeviceRemoveOutput>;

  /** why: replaces a phone's tags (ADR 0092 §1); an empty list clears them. */
  tagDevice(input: DeviceTagInput): Promise<DeviceTagOutput>;
}

export type OperationInput<Name extends OperationName> = z.infer<
  (typeof OPERATIONS)[Name]["input"]
>;
export type OperationOutput<Name extends OperationName> = z.infer<
  (typeof OPERATIONS)[Name]["output"]
>;

// why: not part of `SimlockAdminClient`, so `simlock/admin` does not export it (ADR 0026).

export interface RelayClientMethods {
  /** why: the version the gateway's `hello` negotiated with this worker; undefined on the degraded client of a mismatch. */
  readonly protocolVersion: number | undefined;
  relayRequest(
    input: OperationInput<"relay.request">,
    hooks: Pick<CallHooks, "onRelayHead" | "onRelayInvalid">,
  ): Promise<OperationOutput<"relay.request">>;
  // why: rejects on a connection that holds no link, since a channel is a link's (ADR 0028).
  openChannel(options: { readonly signal: AbortSignal }): Promise<LinkChannel>;
  relayCancel(input: OperationInput<"relay.cancel">): Promise<OperationOutput<"relay.cancel">>;
}

/** why: every call only a gateway makes, over a worker's uplink; `simlock/admin` exports none of them. */
export interface UplinkClientMethods extends RelayClientMethods {
  /** why: ADR 0125 §10: asks the worker of the gateway's install to take no new lease while one updater replaces them both. */
  updateHold(input: OperationInput<"update.hold">): Promise<OperationOutput<"update.hold">>;
}
