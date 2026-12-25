import { findCatalogModel, pairedRuntimes, untaggedRuntimes } from "../contract/catalog/index.js";
import type { ComponentProgress } from "../contract/relay/index.js";
import type { Clock } from "../ports/clock/index.js";
import { DispatchError } from "../dispatch/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { relayComponentInstall } from "./component-relay.js";
import type { FleetOutcomes } from "./fleet-facts.js";
import type { FleetViews, WorkerDirectory } from "./fleet-ports.js";
import type { FleetQueue, FleetWaiter } from "./queue.js";
import {
  hasCapabilities,
  hasPlatform,
  keepsExcept,
  listsModel,
  servesMode,
} from "./routing/index.js";
import type { RoutableRequest } from "./routing/index.js";
import type { WorkerCounts } from "./worker-counts.js";
import type { WorkerView } from "./worker-registry.js";

type WorkerResult = Awaited<ReturnType<typeof relayComponentInstall>>["results"][number];

/** why: ADR 0115 §3: what the gateway remembers of one request's install, in memory for the request's life. */
interface InstallRecord {
  /** why: the level the request needs, which the messages and the catalog's runtimes name. */
  readonly version: string;
  /** why: the id the worker's `component.install` takes, which `componentFor` chose: the version, or the id of the backend the request requires. */
  readonly component: string;
  readonly platform: RoutableRequest["platform"];
  /** why: the model as the last worker asked names it, for the message of a request no worker pairs it for. */
  model: string | undefined;
  /** why: the worker and its message of the latest failed ask, for the request that runs out of workers. */
  lastFailure: { readonly workerId: string; readonly message: string } | undefined;
  /** why: set once an install finished: the worker that installed it and the exact version it answered. */
  finished: { readonly workerId: string; readonly version: string } | undefined;
  /** why: the worker whose `component.install` is running for this request now. */
  asking: string | undefined;
  readonly asked: Set<string>;
  /** why: ADR 0126 §4: the workers left out because an older release refused the request as bad; a request that runs out of other workers waits for them to update instead of ending. */
  readonly skipped: ReadonlySet<string>;
  /** why: set when no worker was left to ask and workers were left out: the request waits, and the record stops a second start. */
  exhausted: boolean;
}

export interface FleetInstallsOptions {
  readonly clock: Clock;
  readonly directory: WorkerDirectory;
  readonly views: Pick<FleetViews, "view" | "views">;
  /** why: an install goes on after its request ended, so the worker stays at work until its answer. */
  readonly openWork: Pick<WorkerCounts, "during">;
  readonly queue: FleetQueue;
  readonly outcomes: FleetOutcomes;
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

  /** why: a request gets at most one install start (ADR 0115 §3); a waiter with a record never starts a second. */
  has(waiter: FleetWaiter): boolean {
    return this.#records.has(waiter);
  }

  /** why: `skip` holds workers that must not be asked, such as one an older release that refused this request as bad (ADR 0126 §4): installing there would not let the request route. */
  start(
    waiter: FleetWaiter,
    target: { readonly component: string; readonly osVersion: string },
    request: RoutableRequest,
    skip: ReadonlySet<string> = new Set(),
  ): boolean {
    const record: InstallRecord = {
      asked: new Set(skip),
      asking: undefined,
      component: target.component,
      exhausted: false,
      finished: undefined,
      lastFailure: undefined,
      model: undefined,
      platform: request.platform,
      skipped: skip,
      version: target.osVersion,
    };
    // why: ADR 0126 §4: with a worker left out, no worker to ask means the request waits as it does without downloads, not that it ends.
    if (skip.size > 0 && this.#pick(request, record) === undefined) return false;
    // why: the request waits in the queue so its timeout and cancel end it as today; `outcomes.enqueue` announces it once it truly waits for capacity. A request refused because the gateway updates is ended there and starts no install.
    if (!this.options.outcomes.holdQueued(waiter)) return true;
    this.#records.set(waiter, record);
    this.#askNext(waiter, record, request);
    return true;
  }

  /** why: ADR 0126 §4: an install that finished on a worker now left out as too old gives the request no route, so its record goes and the walk starts the install on a current worker, or waits when none can take it. */
  dropFinishedOn(waiter: FleetWaiter, left: ReadonlyMap<string, unknown> | undefined): void {
    const finished = this.#records.get(waiter)?.finished;
    if (finished !== undefined && left?.has(finished.workerId) === true)
      this.#records.delete(waiter);
  }

  /** why: ADR 0126 §4: the install ran out of workers while an older one was left out, so the walk waits for an update instead of ending the request. */
  exhausted(waiter: FleetWaiter): boolean {
    return this.#records.get(waiter)?.exhausted === true;
  }

  /** why: ADR 0126 §4: a request that waited for an update asks again once a worker it has not asked can take the install, such as a current worker that joined after; it never asks a worker twice. */
  reopen(
    waiter: FleetWaiter,
    request: RoutableRequest,
    skip: ReadonlySet<string> = new Set(),
  ): boolean {
    const record = this.#records.get(waiter);
    if (record === undefined) return false;
    // why: a worker that refused the request as bad after the install began joins the skip set, and it must not be asked either.
    for (const id of skip) record.asked.add(id);
    if (!record.exhausted || this.#pick(request, record) === undefined) return false;
    record.exhausted = false;
    this.#askNext(waiter, record, request);
    return true;
  }

  #pick(request: RoutableRequest, record: InstallRecord): WorkerView | undefined {
    return this.options.views
      .views()
      .filter((candidate) => this.#askable(candidate, request, record))
      .sort((left, right) => this.#compare(left, right, record))[0];
  }

  #askNext(waiter: FleetWaiter, record: InstallRecord, request: RoutableRequest): void {
    const view = this.#pick(request, record);
    if (view === undefined) {
      this.#fail(waiter, record);
      return;
    }
    record.asking = view.id;
    record.asked.add(view.id);
    const model = this.#modelOf(view, request);
    record.model = model;
    const install = relayComponentInstall(
      {
        clock: this.options.clock,
        directory: this.options.directory,
        views: this.options.views,
      },
      {
        platform: request.platform,
        version: record.component,
        workers: [view.id],
        requesterId: `${this.options.requesterPrefix}${waiter.options.requesterId}`,
        ...(model === undefined ? {} : { model }),
      },
      { onProgress: (progress) => this.#progress(waiter, record, progress) },
    );
    void this.options.openWork.during(view.id, install).then(
      ({ results }) => this.#answered(waiter, record, request, results[0]),
      (error: unknown) =>
        this.#answered(waiter, record, request, {
          error: {
            code: error instanceof DispatchError ? error.code : "INTERNAL",
            message: errorMessage(error),
          },
          outcome: "failed",
          workerId: view.id,
        }),
    );
  }

  /**
   * why: ADR 0115 §3, §5: an install that finished sends the request back to the walk; a worker that
   * says the model cannot run the version ends it at once, because every worker runs the same
   * range check; any other failure moves on to the next worker.
   */
  #answered(
    waiter: FleetWaiter,
    record: InstallRecord,
    request: RoutableRequest,
    result: WorkerResult | undefined,
  ): void {
    record.asking = undefined;
    // why: ADR 0115 §1: the worker's install carries on after its request ended, and its late answer ends or grants nothing.
    if (result === undefined || waiter.state === "granted" || waiter.state === "rejected") return;
    if (result.outcome === "installed" || result.outcome === "already-installed") {
      // why: a worker whose backend names its images by their own id answers that id, which the catalog does not list; the catalog lists the version.
      const namedByBackend = record.component !== record.version;
      record.finished = {
        version: namedByBackend ? record.version : (result.version ?? record.version),
        workerId: result.workerId,
      };
      this.options.onSettled();
      this.#announceWaiting(waiter);
      return;
    }
    this.#failed(waiter, record, request, result);
  }

  #failed(
    waiter: FleetWaiter,
    record: InstallRecord,
    request: RoutableRequest,
    result: WorkerResult,
  ): void {
    const message = result.error?.message ?? `worker ${result.workerId} did not install it`;
    if (result.error?.code === "RUNTIME_MISSING" || result.error?.code === "UNKNOWN_MODEL") {
      this.#reject(
        waiter,
        record,
        "not-served",
        `worker ${result.workerId} cannot run ${record.model ?? request.model ?? "the model"} on it: ${message}`,
      );
      return;
    }
    record.lastFailure = { message, workerId: result.workerId };
    this.#askNext(waiter, record, request);
  }

  // why: ADR 0115 §1: the install ended and the walk did not hand the request to a worker, so it waits as any queued request and its caller hears where it stands.
  #announceWaiting(waiter: FleetWaiter): void {
    if (waiter.state !== "queued") return;
    this.options.outcomes.enqueue(waiter);
  }

  #fail(waiter: FleetWaiter, record: InstallRecord): void {
    if (record.skipped.size > 0) {
      // why: ADR 0126 §4: the workers left out may hold the runtime, so the request waits for one to update, as it does without downloads; the walk reads it again.
      record.exhausted = true;
      this.options.onSettled();
      this.#announceWaiting(waiter);
      return;
    }
    const failure = record.lastFailure;
    this.#reject(
      waiter,
      record,
      "install-failed",
      failure === undefined
        ? "no worker that could serve this request can take the install"
        : `the install on worker ${failure.workerId} failed: ${failure.message}`,
    );
  }

  #reject(
    waiter: FleetWaiter,
    record: InstallRecord,
    reason: "install-failed" | "not-served",
    detail: string,
  ): void {
    this.options.outcomes.reject(
      waiter,
      new DispatchError(
        "RUNTIME_MISSING",
        `Runtime missing for ${record.platform} ${record.version}: ${detail}`,
        { downloadable: false, osVersion: record.version, platform: record.platform, reason },
      ),
      "unresolvable-spec",
    );
  }

  /**
   * why: ADR 0115 §3: a request gets one finished install. While the installing worker's catalog does
   * not list the version, or lists it for the request's model only as a level an image tag reaches
   * (ADR 0118), the request keeps waiting; once the catalog lists it otherwise and the walk still
   * finds the runtime missing, no worker pairs the model with it.
   */
  recheck(waiter: FleetWaiter): void {
    const record = this.#records.get(waiter);
    if (record?.finished === undefined) return;
    const { version, workerId } = record.finished;
    const entry = this.options.views
      .view(workerId)
      ?.catalog?.find((listed) => listed.platform === record.platform);
    if (entry?.runtimes.includes(version) !== true) return;
    const model = waiter.request.model;
    const named = model === undefined ? undefined : findCatalogModel(entry, model);
    const tagOnly =
      named !== undefined &&
      pairedRuntimes(entry, named).includes(version) &&
      !untaggedRuntimes(entry, named).includes(version);
    if (tagOnly) return;
    this.#reject(
      waiter,
      record,
      "not-served",
      `worker ${workerId} installed it, but no worker pairs ${record.model ?? "the model"} with it`,
    );
  }

  #askable(view: WorkerView, request: RoutableRequest, record: InstallRecord): boolean {
    return (
      view.connection === "connected" &&
      !view.drained &&
      view.downloads?.timeoutMs !== undefined &&
      !record.asked.has(view.id) &&
      this.#fits(view, request)
    );
  }

  // why: ADR 0115 §3: the checks routing makes of a worker that do not need a free device, because the install needs none.
  #fits(view: WorkerView, request: RoutableRequest): boolean {
    return (
      hasPlatform(view, request) &&
      listsModel(view, request) &&
      servesMode(view, request) &&
      hasCapabilities.check(view, request) === undefined &&
      keepsExcept.check(view, request) === undefined
    );
  }

  /**
   * why: ADR 0115 §3: a worker already installing this component first, so its waiters share one
   * download; then the most free disk (a worker with no reading last); then the lower id.
   */
  #compare(left: WorkerView, right: WorkerView, record: InstallRecord): number {
    const installing = (view: WorkerView): number =>
      view.installs?.some(
        (entry) => entry.platform === record.platform && entry.component === record.component,
      ) === true
        ? 0
        : 1;
    const free = (view: WorkerView): number => view.load?.disk?.freeBytes ?? -1;
    return (
      installing(left) - installing(right) ||
      free(right) - free(left) ||
      left.id.localeCompare(right.id)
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
        ? { component: record.component, stage: "downloading", waiting: true }
        : {
            component: record.component,
            stage: "downloading",
            waiting: false,
            ...(progress.fraction === undefined
              ? {}
              : { percent: Math.round(progress.fraction * 100) }),
          },
    );
  }
}
