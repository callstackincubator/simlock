import { findCatalogModel } from "../contract/catalog/index.js";
import type { ComponentProgress } from "../contract/relay/index.js";
import type { Clock } from "../ports/clock/index.js";
import { relayComponentInstall } from "./component-relay.js";
import type { FleetViews, WorkerDirectory } from "./fleet-ports.js";
import type { FleetQueue, FleetWaiter } from "./queue.js";
import { hasPlatform, listsModel } from "./routing/index.js";
import type { RoutableRequest } from "./routing/index.js";
import type { WorkerView } from "./worker-registry.js";

/** why: ADR 0115 §3, S2: what the gateway remembers of one request's install, in memory for the request's life. */
interface InstallRecord {
  readonly version: string;
  /** why: the worker whose `component.install` is running for this request now. */
  asking: string | undefined;
  readonly asked: Set<string>;
}

export interface FleetInstallsOptions {
  readonly clock: Clock;
  readonly directory: WorkerDirectory;
  readonly views: Pick<FleetViews, "view" | "views">;
  readonly queue: FleetQueue;
  /** why: the namespaced form a worker already records for a gateway's leases (ADR 0115 §4). */
  readonly requesterPrefix: string;
  /** why: an install ended, so the walk reads the refreshed views again. */
  readonly onSettled: () => void;
}

/**
 * why: ADR 0115 §1: a request whose runtime is missing waits in the gateway's queue while one worker
 * installs it. This asks the worker; the walk skips the request while the install runs and routes
 * it as any waiting request once it ends.
 */
export class FleetInstalls {
  readonly #records = new WeakMap<FleetWaiter, InstallRecord>();

  constructor(private readonly options: FleetInstallsOptions) {}

  /** why: the worker asked now, or `undefined` when no install of this request is running. */
  asking(waiter: FleetWaiter): string | undefined {
    return this.#records.get(waiter)?.asking;
  }

  start(waiter: FleetWaiter, version: string, request: RoutableRequest): void {
    const record: InstallRecord = { asked: new Set(), asking: undefined, version };
    this.#records.set(waiter, record);
    // why: the request waits in the queue so its timeout and cancel end it as today, but its `queued` frame is held back until it truly waits for capacity.
    this.options.queue.enqueue(waiter, { announce: false });
    this.#askNext(waiter, record, request);
  }

  #askNext(waiter: FleetWaiter, record: InstallRecord, request: RoutableRequest): void {
    const view = this.options.views
      .views()
      .filter((candidate) => this.#askable(candidate, request, record))
      .sort((left, right) => left.id.localeCompare(right.id))[0];
    if (view === undefined) return;
    record.asking = view.id;
    record.asked.add(view.id);
    const model = this.#modelOf(view, request);
    void relayComponentInstall(
      {
        clock: this.options.clock,
        directory: this.options.directory,
        views: this.options.views,
      },
      {
        platform: request.platform,
        version: record.version,
        workers: [view.id],
        requesterId: `${this.options.requesterPrefix}${waiter.options.requesterId}`,
        ...(model === undefined ? {} : { model }),
      },
      { onProgress: (progress) => this.#progress(waiter, record, progress) },
    ).then(() => {
      record.asking = undefined;
      this.options.onSettled();
    });
  }

  #askable(view: WorkerView, request: RoutableRequest, record: InstallRecord): boolean {
    return (
      view.connection === "connected" &&
      view.downloads?.timeoutMs !== undefined &&
      !record.asked.has(view.id) &&
      hasPlatform(view, request) &&
      listsModel(view, request)
    );
  }

  // why: ADR 0115 §1: the worker's own name for the model, as its catalog lists it, so the worker finds it.
  #modelOf(view: WorkerView, request: RoutableRequest): string | undefined {
    if (request.model === undefined) return undefined;
    const entry = view.catalog?.find((listed) => listed.platform === request.platform);
    return entry === undefined ? undefined : findCatalogModel(entry, request.model);
  }

  #progress(waiter: FleetWaiter, record: InstallRecord, progress: ComponentProgress): void {
    this.options.queue.notifyProgress(
      waiter,
      progress.stage === "waiting"
        ? { component: record.version, stage: "downloading", waiting: true }
        : {
            component: record.version,
            stage: "downloading",
            waiting: false,
            ...(progress.fraction === undefined
              ? {}
              : { percent: Math.round(progress.fraction * 100) }),
          },
    );
  }
}
