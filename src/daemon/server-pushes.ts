import type { EventBus, EventEnvelope } from "../bus/index.js";
import {
  PUSH_SCHEMAS,
  type ComponentProgress,
  type SeedProgress,
} from "../contract/relay/index.js";
import type { LeaseProgress } from "../core/domain/index.js";
import { type RequestId, serializeFrame } from "../daemon-protocol/index.js";
import type { IpcConnection } from "../ports/link/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { SeedKind } from "../dispatch/index.js";
import { type Connection, parseOutput, writeFrame, writeLine } from "./server-connection.js";

// why: a handover session shares its owner's principal but is held to one lease (ADR 0098 §2), named by its id and grant time, so a push about another lease, or a later lease with the same id, never reaches it.
function reachesLease(
  connection: Connection,
  leaseId: string,
  grantedAt: number | undefined,
): boolean {
  const scope = connection.session?.scope;
  return scope === undefined || (scope.leaseId === leaseId && scope.grantedAt === grantedAt);
}

// why: the bound ADR 0146 §5 sets for the HTTP event stream, for the same bursts: the 20,000 events a worker's catch-up may bring at once are 8 MB, so a subscriber that reads at all stays far below it.
const MAX_UNREAD_EVENT_BYTES = 32 * 1024 * 1024;

interface ConnectionPushesOptions {
  readonly connections: ReadonlySet<Connection>;
  readonly eventBus: EventBus;
  readonly logger: Logger;
}

export class ConnectionPushes {
  #eventSubscriptionSeq = 0;

  constructor(private readonly options: ConnectionPushesOptions) {}

  /** why: Connection-scoped: tears down any existing `events.subscribe` unconditionally (matches
   * the pre-dispatcher behaviour -- a second `subscribe` replaces the first), then, if asked,
   * wires a fresh one that pushes every bus event to this connection. Kept in `DaemonServer`
   * because event delivery is a push (ADR §2: pushes stay with the transport); the dispatcher's
   * `events.subscribe`/`events.unsubscribe` handlers do nothing but call this. */
  manageEventSubscription(connection: Connection, subscribe: boolean): string | undefined {
    connection.unsubscribeEvents?.();
    connection.unsubscribeEvents = undefined;
    connection.subscriptionId = undefined;
    if (!subscribe) return undefined;
    this.#eventSubscriptionSeq += 1;
    const subscriptionId = `sub_${this.#eventSubscriptionSeq}`;
    connection.subscriptionId = subscriptionId;
    connection.unsubscribeEvents = this.options.eventBus.subscribeAll((event) => {
      const line = this.#eventLine(subscriptionId, event);
      const bytes = Buffer.byteLength(line);
      if (connection.unreadEventBytes + bytes > MAX_UNREAD_EVENT_BYTES) {
        this.#cutOff(connection);
        return;
      }
      connection.unreadEventBytes += bytes;
      void writeLine(connection.socket, line).then(() => {
        connection.unreadEventBytes -= bytes;
      });
    });
    return subscriptionId;
  }

  // why: the whole connection closes, since a subscription that only fell silent would look like a quiet daemon; the client connects again and reads what it missed from the history.
  #cutOff(connection: Connection): void {
    this.manageEventSubscription(connection, false);
    this.options.logger.warn("Closed a connection that does not read its events", {
      principal: connection.principal,
      unreadBytes: connection.unreadEventBytes,
    });
    void connection.socket.close().catch(() => undefined);
  }

  relayHead(
    socket: IpcConnection,
    requestId: RequestId,
    status: number,
    headers: readonly (readonly [string, string])[],
  ): Promise<void> {
    return writeFrame(socket, {
      push: "relay-head",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS["relay-head"],
        { headers, requestId, status },
        "push:relay-head",
      ),
    });
  }

  async seedProgress(
    socket: IpcConnection,
    requestId: RequestId,
    kind: SeedKind,
    progress: SeedProgress,
  ): Promise<void> {
    return writeFrame(socket, {
      push: "seed-progress",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS["seed-progress"],
        { kind, progress, requestId },
        "push:seed-progress",
      ),
    });
  }

  async componentProgress(
    socket: IpcConnection,
    requestId: RequestId,
    progress: ComponentProgress,
    workerId: string | undefined,
  ): Promise<void> {
    return writeFrame(socket, {
      push: "component-progress",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS["component-progress"],
        { progress, requestId, ...(workerId === undefined ? {} : { workerId }) },
        "push:component-progress",
      ),
    });
  }

  /**
   * why: ADR 0005 §19a: `output` carries the originating request's frame id, exactly as `progress`
   * does, so a connection running more than one command routes each chunk to its own call.
   *
   * The returned promise is the backpressure signal, so it has to mean "this frame is out":
   * `IpcConnection.write` resolves on the socket's own write callback, which Node fires once
   * the chunk has been flushed rather than merely queued -- so awaiting it is waiting for the
   * drain a `write()` returning `false` would otherwise announce. `DaemonServer#execDevice` returns it to
   * the dispatcher, which stops reading the child until then.
   */
  async output(
    socket: IpcConnection,
    requestId: RequestId,
    stream: "stdout" | "stderr",
    chunk: string | Uint8Array,
  ): Promise<void> {
    return writeFrame(socket, {
      push: "output",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS.output,
        typeof chunk === "string"
          ? { chunk, requestId, stream }
          : { chunk: Buffer.from(chunk).toString("base64"), encoding: "base64", requestId, stream },
        "push:output",
      ),
    });
  }

  /**
   * why: ADR 0005 §19a: `started` carries the originating request's frame id, exactly as `output`
   * does. It is the one fact a gateway forwarding this command cannot infer for itself -- see
   * `startedPushSchema`'s own doc -- so the worker that knows it sends it.
   */
  async started(socket: IpcConnection, requestId: RequestId): Promise<void> {
    return writeFrame(socket, {
      push: "started",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS.started,
        { requestId },
        "push:started",
      ),
    });
  }

  /** why: ADR §8: `progress` carries the originating request's frame id, so a client with more than
   * one lease request in flight on the same connection can route each push to its own call. */
  async progress(
    socket: IpcConnection,
    requestId: RequestId,
    progress: LeaseProgress,
  ): Promise<void> {
    return writeFrame(socket, {
      push: "progress",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS.progress,
        { requestId, progress },
        "push:progress",
      ),
    });
  }

  #eventLine(subscriptionId: string, event: EventEnvelope): string {
    return serializeFrame({
      push: "event",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS.event,
        { subscriptionId, event },
        "push:event",
      ),
    });
  }

  /**
   * why: Pushes a lease-ended fact to every live connection whose principal owns `leaseId` (ADR
   * 0003 §8, kept by ADR 0004 §5: these are facts about the device, not a liveness channel).
   * Reacts to the existing post-commit lease.expired / lease.released facts (observer-only; no
   * transaction waits on this). `ownerId` comes from the event payload, not a registry lookup:
   * by the time this fires the lease has already been removed from the registry.
   */
  notifyLeaseLost(
    leaseId: string,
    deviceId: string,
    reason: string,
    ownerId: string,
    grantedAt?: number,
  ): void {
    for (const connection of this.options.connections) {
      // why: Suppresses the push for exactly the connection that asked for this release itself
      // (see `selfInitiatedReleases`'s comment) -- every other connection sharing the owner
      // still gets pushed, which is the owner-routed fan-out this PR adds.
      if (connection.selfInitiatedReleases.delete(leaseId)) continue;
      if (connection.principal !== ownerId || !reachesLease(connection, leaseId, grantedAt))
        continue;
      void this.#pushLeaseLost(connection.socket, { deviceId, leaseId, reason });
    }
  }

  async #pushLeaseLost(
    socket: IpcConnection,
    payload: { readonly deviceId: string; readonly leaseId: string; readonly reason: string },
  ): Promise<void> {
    await writeFrame(socket, {
      push: "lease-lost",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS["lease-lost"],
        payload,
        "push:lease-lost",
      ),
    });
  }

  notifyDeviceUnhealthy(
    leaseId: string,
    deviceId: string,
    ownerId: string,
    grantedAt?: number,
  ): void {
    for (const connection of this.options.connections) {
      if (connection.principal !== ownerId || !reachesLease(connection, leaseId, grantedAt))
        continue;
      void this.#pushDeviceUnhealthy(connection.socket, { deviceId, leaseId, reason: "crashed" });
    }
  }

  async #pushDeviceUnhealthy(
    socket: IpcConnection,
    payload: { readonly deviceId: string; readonly leaseId: string; readonly reason: "crashed" },
  ): Promise<void> {
    await writeFrame(socket, {
      push: "device-unhealthy",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS["device-unhealthy"],
        payload,
        "push:device-unhealthy",
      ),
    });
  }

  notifyDeviceRecovered(
    leaseId: string,
    deviceId: string,
    attempts: number,
    ownerId: string,
    grantedAt?: number,
  ): void {
    for (const connection of this.options.connections) {
      if (connection.principal !== ownerId || !reachesLease(connection, leaseId, grantedAt))
        continue;
      void this.#pushDeviceRecovered(connection.socket, { attempts, deviceId, leaseId });
    }
  }

  async #pushDeviceRecovered(
    socket: IpcConnection,
    payload: { readonly attempts: number; readonly deviceId: string; readonly leaseId: string },
  ): Promise<void> {
    await writeFrame(socket, {
      push: "device-recovered",
      payload: parseOutput(
        this.options.logger,
        PUSH_SCHEMAS["device-recovered"],
        payload,
        "push:device-recovered",
      ),
    });
  }
}
