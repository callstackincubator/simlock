import { readsEveryLease, requestedDevice } from "../contract/index.js";
import { effectiveAllowDownload } from "../core/config/index.js";
import { UnknownLeaseError } from "../core/errors/index.js";
import { RuntimeMissingError, type DeviceRequest, type Platform } from "../driver-api/index.js";
import { capacityReasonOf } from "../leasing/index.js";
import { NoCapacityError } from "../leasing/errors/index.js";
import { CredentialEvents, DispatchError, principalAsRequester } from "../dispatch/index.js";
import { requireCapabilities, unservedNames, virtualTagsOf } from "./dispatcher-capabilities.js";
import { leasesFor, withUse } from "./dispatcher-device-views.js";
import type { DispatcherOptions, Handler } from "./dispatcher-options.js";
import { leaseRequestRefusal } from "./lease-request-refusal.js";
import { localAdmission, type LocalAdmissionAnswer } from "./local-admission.js";
import { localLeasesDenied } from "./local-leases-denied.js";
import { UnadmittedRequests } from "./unadmitted-requests.js";

function withDownloadsDisabledOnRefusal(error: unknown): void {
  if (error instanceof RuntimeMissingError) RuntimeMissingError.withDownloadsDisabled(error);
}

export class LeaseHandlers {
  readonly #unadmitted = new UnadmittedRequests();

  readonly #credentialEvents: CredentialEvents;

  constructor(private readonly options: DispatcherOptions) {
    this.#credentialEvents = new CredentialEvents(options.eventBus, "daemon");
  }

  readonly leaseRequest: Handler<"lease.request"> = async (input, session) => {
    const request: DeviceRequest = requestedDevice(input);
    this.#requireTtlWithinCap(input.ttlMs);
    const requesterId = input.requesterId ?? principalAsRequester(session.principal);
    // fallow-ignore-next-line complexity -- lease payload assembly and the download-policy rewrite are one transaction, moved verbatim from DaemonServer's former #requestLease.
    return this.#unadmitted.track(requesterId, async (admittedHook) => {
      const requestedAllowDownload = input.allowDownload ?? false;
      const downloadsPolicy = this.options.config.downloads.policy;
      // why: `owner` is read only from the gateway's uplink, never from role alone: HTTP's `operator` token
      // maps to `admin`, so a role check would let any operator name someone else's owner. Refused, not ignored.
      if (input.owner !== undefined && session.isGatewayUplink !== true) {
        throw new DispatchError(
          "FORBIDDEN",
          "Only the gateway's own uplink session may set lease.request's `owner` field",
        );
      }
      // why: Uplink only, refused before anything is stored: a probe is never queued on a worker, so it must say `noWait`.
      if (input.fleetRequestId !== undefined) {
        if (session.isGatewayUplink !== true) {
          throw new DispatchError(
            "FORBIDDEN",
            "Only the gateway's own uplink session may set lease.request's `fleetRequestId` field",
          );
        }
        if (input.noWait !== true) {
          throw new DispatchError(
            "BAD_REQUEST",
            "lease.request's `fleetRequestId` is sent only with `noWait: true`",
          );
        }
      }
      // why: ADR 0097: a joined worker that denies local leases starts one only for its gateway's uplink, before anything is stored; a replay of a stored request starts nothing, so it is answered as always. The look here spares a new request the capability check; leasing refuses again inside its decision lock, where a record evicted since cannot slip through.
      const { localLeases, url: gatewayUrl } = this.options.config.gateway;
      const refusesLocal =
        localLeases === "deny" && gatewayUrl !== undefined && session.isGatewayUplink !== true;
      if (refusesLocal && !this.options.leases.hasRequest(requesterId, input.idempotencyKey)) {
        throw localLeasesDenied(gatewayUrl);
      }
      // why: ADR 0091 §3: a replay is answered from the stored request, so a capability that changed since is not checked again.
      // why: ADR 0092 §3: a physical request's names the worker does not serve are left to the phone's tags, which leasing checks.
      let deviceTags: readonly string[] = [];
      let admission: LocalAdmissionAnswer = { priority: 0 };
      if (!this.options.leases.hasRequest(requesterId, input.idempotencyKey)) {
        requireBaselineBackend(this.options, input);
        if (input.physical === true) {
          deviceTags = await unservedNames(this.options, input.requires, []);
        } else {
          requireOneBackend(this.options, input);
          await requireCapabilities(
            this.options,
            input.requires,
            virtualTagsOf(this.options, input.platform),
          );
        }
        admission = await localAdmission(this.options, input, {
          principal: session.principal,
          requesterId,
          uplink: session.isGatewayUplink === true,
        });
      }
      const ownerId = input.owner ?? session.principal;
      try {
        const grant = await this.options.leases.request(request, {
          allowDownload: effectiveAllowDownload(downloadsPolicy, requestedAllowDownload),
          noWait: input.noWait ?? false,
          ownerId,
          requesterId,
          ...(session.onProgress === undefined ? {} : { onProgress: session.onProgress }),
          onAdmitted: admittedHook(session.onRequestAdmitted),
          // why: the book stores the refusal as it settles, so the policy wording goes in before that, and a replay under the same key reads it too.
          ...(downloadsPolicy === "never"
            ? { rewriteFailure: withDownloadsDisabledOnRefusal }
            : {}),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          ...(refusesLocal ? { refuseNew: () => localLeasesDenied(gatewayUrl) } : {}),
          ...("refusal" in admission ? { refuseNew: () => admission.refusal } : {}),
          ...(input.leaseId === undefined ? {} : { leaseId: input.leaseId }),
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(input.requires === undefined ? {} : { requires: input.requires }),
          ...(deviceTags.length === 0 ? {} : { deviceTags }),
          ...("priority" in admission && admission.priority !== 0
            ? { priority: admission.priority }
            : {}),
          ...(input.fleetRequestId === undefined ? {} : { fleetRequestId: input.fleetRequestId }),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
        });
        const { device } = grant;
        return {
          ...grant,
          lease: withUse(this.options, grant.lease),
          device: device.physical ? { ...device, class: device.spec.class } : device,
        };
      } catch (error: unknown) {
        const refusal = leaseRequestRefusal(error);
        if (refusal !== undefined) throw refusal;
        if (error instanceof NoCapacityError) {
          const capacityReason = capacityReasonOf(error.reason);
          if (capacityReason !== undefined) {
            throw new DispatchError("NO_CAPACITY", error.message, { capacityReason });
          }
        }
        // why: The lease path sees only the clamped-to-false permission, so this is the one place that can
        // tell the caller that config, not missing consent, blocked the download.
        if (downloadsPolicy === "never" && error instanceof RuntimeMissingError) {
          RuntimeMissingError.withDownloadsDisabled(error);
        }
        throw error;
      }
    });
  };

  readonly leaseCancel: Handler<"lease.cancel"> = async (input, session) => {
    const requesterId = input.requesterId ?? session.principal;
    await this.#unadmitted.settled(requesterId);
    const result = await this.options.queue.cancelPending(
      requesterId,
      input.platform,
      session.role === "admin" ? undefined : session.principal,
    );
    return { result };
  };

  readonly leaseRenew: Handler<"lease.renew"> = async (input) => {
    this.#requireTtlWithinCap(input.ttlMs);
    return withUse(this.options, await this.options.leases.renew(input.leaseId, input.ttlMs));
  };

  #requireTtlWithinCap(ttlMs: number | undefined): void {
    const maxTtlMs = this.options.config.lease.maxTtlMs;
    if (ttlMs !== undefined && ttlMs > maxTtlMs) {
      throw new DispatchError(
        "BAD_REQUEST",
        `ttlMs ${String(ttlMs)} exceeds lease.maxTtlMs (${String(maxTtlMs)})`,
      );
    }
  }

  readonly leaseHandover: Handler<"lease.handover"> = async (input, session) => {
    const lease = this.options.registry.snapshot.leases.find(
      (candidate) => candidate.id === input.leaseId,
    );
    if (lease === undefined) throw new UnknownLeaseError(input.leaseId);
    const handovers = this.options.handovers;
    if (handovers === undefined)
      throw new DispatchError("INTERNAL", "Handover store is unavailable");
    const { record, secret } = await handovers.create({
      leaseId: lease.id,
      grantedAt: lease.grantedAt,
      ownerId: lease.ownerId,
    });
    this.#credentialEvents.handoverCreated(record, session);
    return {
      secret,
      handover: { id: record.id, leaseId: record.leaseId, createdAt: record.createdAt },
    };
  };

  readonly leaseRelease: Handler<"lease.release"> = async (input) => {
    await this.options.leases.release(input.leaseId, "explicit");
    return { leaseId: input.leaseId };
  };

  readonly leaseReleaseAll: Handler<"lease.release-all"> = async () => {
    const leaseIds = await this.options.leases.releaseAll("killed");
    return { leaseIds: [...leaseIds] };
  };

  readonly leaseReleaseRun: Handler<"lease.release-run"> = async (input, session) => {
    const released = await this.options.leases.releaseRun(
      input.runId,
      session.role === "admin" ? undefined : session.principal,
    );
    return { leaseIds: [...released.leaseIds], requestIds: [...released.requestIds] };
  };

  readonly leaseGet: Handler<"lease.get"> = (input, session) => {
    const lease = this.options.registry.snapshot.leases.find(
      (candidate) => candidate.id === input.leaseId,
    );
    if (
      lease === undefined ||
      (!readsEveryLease(session.role) && lease.ownerId !== session.principal)
    ) {
      throw new UnknownLeaseError(input.leaseId);
    }
    return { lease: withUse(this.options, lease) };
  };

  readonly leaseList: Handler<"lease.list"> = (_input, session) => ({
    leases: leasesFor(this.options, session),
  });
}

/** why: ADR 0102 §5: one device is made on one backend, so a `requires` naming two running backends carries neither. */
function requireOneBackend(
  options: DispatcherOptions,
  input: { readonly platform: Platform; readonly requires?: readonly string[] | undefined },
): void {
  const running = options.catalog.backends(input.platform);
  const named = (input.requires ?? []).filter((name) => running.includes(name));
  if (named.length < 2) return;
  throw new DispatchError(
    "CAPABILITY_MISSING",
    `No one ${input.platform} backend here carries ${named.join(", ")}`,
    { capabilities: named },
  );
}

/** why: ADR 0102 §5: a baseline's copy runs on the backend that saved it, so a `requires` naming another running backend cannot be served, and a baseline of a backend that is not running is refused at once, as a `requires` of it is, never queued for an engine that may not return. */
function requireBaselineBackend(
  options: DispatcherOptions,
  input: {
    readonly baseline?: string | undefined;
    readonly platform: Platform;
    readonly requires?: readonly string[] | undefined;
  },
): void {
  const backend = baselineBackendOf(options, input);
  if (backend === undefined) return;
  const running = options.catalog.backends(input.platform);
  const others = (input.requires ?? []).filter(
    (name) => name !== backend && running.includes(name),
  );
  if (others.length > 0) {
    throw new DispatchError(
      "CAPABILITY_MISSING",
      `Baseline ${input.baseline} was saved on ${backend}; it cannot serve ${others.join(", ")}`,
      { capabilities: others },
    );
  }
  if (running.includes(backend)) return;
  throw new DispatchError("CAPABILITY_MISSING", `This worker cannot serve ${backend}`, {
    capabilities: [backend],
  });
}

/** why: the backend a named baseline was saved on, none when the request names no baseline, the baseline is another platform's, the platform makes no virtual device (ADR 0084 §2, left to the resolver's refusal), or it has no backend concept. */
function baselineBackendOf(
  options: DispatcherOptions,
  input: { readonly baseline?: string | undefined; readonly platform: Platform },
): string | undefined {
  const current =
    input.baseline === undefined ? undefined : options.baselines?.current(input.baseline);
  if (
    current?.platform !== input.platform ||
    options.config[input.platform].virtualDevices === false ||
    !options.catalog.hasBackends(input.platform)
  ) {
    return undefined;
  }
  // why: ADR 0131 §4: a baseline that names none was saved on the platform's declared default.
  return current.backend ?? options.catalog.defaultBackend(input.platform);
}
