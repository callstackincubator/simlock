import { buildCapacityFigures } from "../core/capacity/index.js";
import { redactConfig } from "../core/config/index.js";
import { type DeviceMode } from "../driver-api/index.js";
import { consoleUrlField } from "../contract/grammar/index.js";
import {
  boundedReason,
  fitPlatformCatalog,
  readsEveryLease,
  type Role,
  type StatusGateway,
  withoutQuarantineMessages,
} from "../contract/index.js";
import { readCapabilities, virtualTagsOf } from "./dispatcher-capabilities.js";
import { decorateDevice, leasesFor, waitingFor, withUse } from "./dispatcher-device-views.js";
import type { DispatcherOptions, Handler } from "./dispatcher-options.js";
import type { AutoUpdateStatus } from "../contract/index.js";
import { autoUpdateStatusOf } from "./auto-update.js";
import type { UpdateProgress } from "./update-coordinator.js";

/** why: every model of a worker is served in the worker's modes, so each listed detail carries them; a gateway merges them per model. */
function withModelModes(
  entry: { readonly modelDetails?: Readonly<Record<string, object>> },
  modes: readonly DeviceMode[],
): { modelDetails?: Record<string, object> } {
  if (entry.modelDetails === undefined) return {};
  return {
    modelDetails: Object.fromEntries(
      Object.entries(entry.modelDetails).map(([model, detail]) => [
        model,
        { ...detail, modes: [...modes] },
      ]),
    ),
  };
}

export class StatusHandlers {
  constructor(private readonly options: DispatcherOptions) {}

  readonly catalogGet: Handler<"catalog.get"> = async (input) => ({
    platforms: (await this.options.catalog.listCatalog(input.platform))
      .map(fitPlatformCatalog)
      .map((entry) => this.#withDefaults(entry))
      .map((entry) => this.#withVirtualTags(entry)),
  });

  /** why: ADR 0066 §5 and ADR 0078 §3: a gateway routes by the worker's default mode and served modes (iOS) and default image tag (Android), which only config knows. */
  #withDefaults<
    Entry extends {
      readonly platform: string;
      readonly modelDetails?: Readonly<Record<string, object>>;
    },
  >(entry: Entry): Entry {
    const { ios, android } = this.options.config;
    if (entry.platform === "ios") {
      // why: a worker that serves no mode now still sends the ones it is set to: absent would mean both, and its refusal sends a gateway to the next worker (ADR 0133 §4).
      const inEffect = this.options.iosModes?.served ?? ios.modes;
      const modes = inEffect.length === 0 ? ios.modes : inEffect;
      // why: sent only when one mode is served, because absent already means both for every older worker (ADR 0082 §4).
      return {
        ...entry,
        defaultMode: ios.defaultMode,
        ...(modes.length === 1 ? { modes } : {}),
        ...(modes.length === 1 ? withModelModes(entry, modes) : {}),
      };
    }
    if (entry.platform === "android" && android.defaultImageTag !== undefined) {
      return { ...entry, defaultImageTag: android.defaultImageTag };
    }
    return entry;
  }

  /** why: ADR 0092 §2: sent only when non-empty, so an entry with none is what a worker from before it sends. */
  #withVirtualTags<Entry extends { readonly platform: string }>(entry: Entry): Entry {
    if (entry.platform !== "ios" && entry.platform !== "android") return entry;
    const tags = virtualTagsOf(this.options, entry.platform);
    return tags.length === 0 ? entry : { ...entry, virtualTags: tags };
  }

  readonly statusGet: Handler<"status.get"> = async (_input, session) => {
    const daemon = {
      health: this.options.health(),
      mode: this.options.config.mode,
      ...consoleUrlField(this.options.config.http),
      version: this.options.version,
      ...this.#updateFields(),
      autoUpdate: this.#autoUpdate(),
    };
    const host = this.options.hostFacts();
    const load = this.options.load?.();
    const loadField = load === undefined ? {} : { load };
    const gatewayField = this.#gatewayField(session.role);
    const memoryPressure = this.options.memoryPressure?.();
    // why: while starting, the registry has not been checked against the machine, so what it holds
    // is a claim nobody has looked at; the answer is the daemon, its host and the load reading.
    const history = this.options.eventHistory.status();
    if (daemon.health === "starting")
      return { daemon, ...gatewayField, history, host, ...loadField };
    const capabilities = await readCapabilities(this.options);
    const snapshot = this.options.registry.snapshot;
    const answer = {
      ...(capabilities === undefined ? {} : { capabilities }),
      capacity: {
        ...buildCapacityFigures(snapshot.virtualDevices, this.options.capacity),
        ...(memoryPressure === undefined ? {} : { memoryPressure }),
      },
      devices: snapshot.devices.map((device) => decorateDevice(this.options, device)),
      daemon,
      ...gatewayField,
      history,
      host,
      ...loadField,
      installs: [...this.options.components.inProgress()],
      leases: leasesFor(this.options, session),
      physicalQueueDepth: this.options.queue.physicalQueueDepth,
      queueDepth: this.options.queue.queueDepth,
      waiting: waitingFor(this.options, session),
      warmPool: this.options.warmPool.figures(),
    };
    return readsEveryLease(session.role) ? answer : withoutQuarantineMessages(answer);
  };

  #autoUpdate(): AutoUpdateStatus {
    return (
      this.options.updateControl?.status().autoUpdate ?? autoUpdateStatusOf(this.options.config)
    );
  }

  /** why: the reason can name a host, so only an admin session gets it. */
  #gatewayField(role: Role): { readonly gateway?: StatusGateway } {
    const gateway = this.options.gatewayState?.();
    if (gateway === undefined) return {};
    const { reason, ...shown } = gateway;
    if (role !== "admin" || reason === undefined) return { gateway: shown };
    return { gateway: { ...shown, reason: boundedReason(reason) } };
  }

  #updateFields(): UpdateProgress {
    return (
      this.options.update?.state() ?? { update: null, lastUpdateFailure: null, latestVersion: null }
    );
  }

  readonly listGet: Handler<"list.get"> = (input) => {
    const snapshot = this.options.registry.snapshot;
    switch (input.kind) {
      case "leases":
        return snapshot.leases.map((lease) => withUse(this.options, lease));
      case "rules":
        return this.options.reaper.rules;
      case "requests":
        return [...this.options.queue.waitingRequests()];
      case "devices":
      case undefined:
        return snapshot.devices.map((device) => decorateDevice(this.options, device));
    }
  };

  readonly configGet: Handler<"config.get"> = (input) =>
    input.showSecrets === true ? this.options.config : redactConfig(this.options.config);
}
