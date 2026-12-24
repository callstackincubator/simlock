// why: only command modules import this -- the router never does, so `--help` and a usage
// error never load the human renderers.
import { isNewerVersion } from "../contract/grammar/index.js";
import type {
  BaselineRemoveOutput,
  BaselineSaveOutput,
  StatusGetOutput,
  UpdateStatusOutput,
  WorkerView,
} from "../admin/index.js";
import type { BaselineEntry } from "../contract/index.js";
import type { ServiceManagerName, ServiceState } from "../ports/service/index.js";
import { gonePaths } from "../shared/error-message/index.js";
import { escapeControl as esc } from "./escape.js";
import type { OutdatedNode } from "./service-node.js";
import { formatWaitingRequests } from "./waiting-requests.js";

export function formatWorkers(
  workers: WorkerView[],
  options: { readonly installs?: boolean; readonly now: number },
): string {
  if (workers.length === 0) return "No workers have connected to this gateway.";
  const { installs: showInstalls, now } = options;
  return workers
    .map((worker) => {
      const installs =
        showInstalls === true
          ? (worker.installs ?? []).map((install) => `\n  ${formatInstall(install, now)}`).join("")
          : "";
      const load = workerLoadLine(worker, now);
      const label =
        worker.label === undefined ? esc(worker.id) : `${esc(worker.id)} (${esc(worker.label)})`;
      const state = workerState(worker);
      const capacity =
        worker.capacity === undefined
          ? "capacity unknown"
          : `ios ${worker.capacity.ios.running}/${worker.capacity.ios.limit}, ` +
            `android ${worker.capacity.android.running}/${worker.capacity.android.limit}`;
      const skew =
        worker.protocol === undefined
          ? ""
          : ` -- protocol ${worker.protocol.worker.min}-${worker.protocol.worker.max}` +
            ` vs gateway ${worker.protocol.gateway.min}-${worker.protocol.gateway.max}`;
      const host = worker.host === undefined ? "" : ` -- ${formatHost(worker.host)}`;
      const capabilities = (worker.capabilities ?? [])
        .map((entry) =>
          entry.state === "unavailable"
            ? ` -- ${esc(entry.name)} unavailable: ${esc(entry.reason ?? "unknown")}`
            : ` -- ${esc(entry.name)} ${esc(entry.state)}`,
        )
        .join("");
      const memory = memoryStep(worker);
      return `${label}: ${state} -- ${capacity}, ${leaseCount(worker)}${skew}${workerVersion(worker)}${host}${capabilities}${memory}${load}${workerBaselinesLine(worker)}${installs}`;
    })
    .join("\n");
}

function memoryStep(worker: WorkerView): string {
  if (worker.connection === "disconnected") return "";
  switch (worker.capacity?.memoryPressure?.step) {
    case "warming-paused":
      return " -- memory: warming paused";
    case "new-devices-paused":
      return " -- memory: new devices paused";
    default:
      return "";
  }
}

function workerLoadLine(worker: WorkerView, now: number): string {
  if (worker.connection === "disconnected") return "\n  Load: no reading while disconnected";
  if (worker.load === undefined) return "";
  const { readAt, ...parts } = worker.load;
  return `\n  ${formatLoadLine(parts, Math.ceil(Math.max(0, now - readAt) / 1000))}`;
}

function workerState(worker: WorkerView): string {
  return [
    worker.connection,
    ...(worker.health === "starting" ? ["starting"] : []),
    ...(worker.drained ? ["drained"] : []),
  ].join(", ");
}

function workerVersion(worker: WorkerView): string {
  const { held, latestVersion, update, version } = worker;
  const available =
    version !== undefined && latestVersion != null && isNewerVersion(latestVersion, version)
      ? ` (${esc(latestVersion)} available)`
      : "";
  const running = version === undefined ? "" : ` -- simlock ${esc(version)}${available}`;
  const updating =
    update == null ? "" : ` -- updating to ${esc(update.to)}: ${updateStage(update)}`;
  return `${running}${updating}${held === true ? " -- held for an automatic update" : ""}`;
}

function updateStage(update: NonNullable<WorkerView["update"]>): string {
  if (update.stage !== "waiting") return update.stage;
  return `waiting for ${update.leases} ${update.leases === 1 ? "lease" : "leases"}`;
}

function leaseCount(worker: WorkerView): string {
  if (worker.leases === undefined) return "leases unknown";
  return `${String(worker.leases.length)} lease(s)`;
}

function formatInstall(
  install: NonNullable<StatusGetOutput["installs"]>[number],
  now: number,
): string {
  const where = install.workerId === undefined ? "" : ` on ${esc(install.workerId)}`;
  const ageSeconds = Math.max(0, Math.round((now - install.since) / 1000));
  const waiters = `${String(install.waiters)} waiter${install.waiters === 1 ? "" : "s"}`;
  return `Install ${esc(install.platform)} ${esc(install.component)}${where}: ${esc(install.state)} for ${String(ageSeconds)}s, ${waiters}`;
}

function formatGibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function formatHost(host: StatusGetOutput["host"]): string {
  const system = esc(`${host.os} ${host.osVersion} ${host.arch}`);
  const tools = host.tools.map((tool) =>
    esc(`${tool.name} ${tool.version}${tool.build === undefined ? "" : ` (${tool.build})`}`),
  );
  return tools.length === 0 ? system : `${system}; ${tools.join(", ")}`;
}

function roundHalfUp(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.floor(value * scale + 0.5) / scale;
}

function formatLoadBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const mebibytes = Math.floor(bytes / 2 ** 20 + 0.5);
  if (mebibytes < 1024) return `${mebibytes} MiB`;
  return `${roundHalfUp(bytes / 2 ** 30, 1).toFixed(1)} GiB`;
}

function formatLoadCores(cores: number): string {
  if (cores < 0.005) return "<0.01";
  return String(roundHalfUp(cores, cores < 0.1 ? 2 : 1));
}

function formatLoadLine(
  load: Pick<NonNullable<StatusGetOutput["load"]>, "cpu" | "disk" | "memory">,
  ageSeconds: number,
): string {
  const { cpu, disk, memory } = load;
  const unread = (text: string): string[] => [text];
  const cpuPart =
    cpu === undefined
      ? unread("CPU unavailable")
      : [
          `CPU ${roundHalfUp(cpu.busyPercent, 0)}% busy (${formatLoadCores(cpu.cores)} ${
            cpu.cores === 1 ? "core" : "cores"
          }${cpu.limited ? ", limit" : ""})`,
        ];
  const memoryParts =
    memory === undefined
      ? unread("memory unavailable")
      : [
          `memory ${formatLoadBytes(memory.availableBytes)} of ${formatLoadBytes(memory.totalBytes)} available${memory.limited ? " (limit)" : ""}`,
          `swap ${formatLoadBytes(memory.swapUsedBytes)} used`,
          ...(memory.pressure === undefined ? [] : [`pressure ${memory.pressure}`]),
        ];
  const diskPart =
    disk === undefined
      ? unread("disk unavailable")
      : [`disk ${formatLoadBytes(disk.freeBytes)} of ${formatLoadBytes(disk.totalBytes)} free`];
  const age = `read ${String(ageSeconds)}s ago`;
  return `Load: ${[...cpuPart, ...memoryParts, ...diskPart, age].join(" · ")}`;
}

function memoryPressureLines(status: StatusGetOutput): string[] {
  const pressure = status.capacity?.memoryPressure;
  if (pressure === undefined || pressure.step === "none") return [];
  const { cause, since } = pressure;
  const words = pressure.step === "warming-paused" ? "warming paused" : "new devices paused";
  const at = new Date(since ?? 0);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const why =
    cause?.trigger === "floor"
      ? `${cause.availablePercent}% available, floor ${cause.floorPercent}%`
      : `pressure ${cause?.level}`;
  return [`Memory pressure: ${words} since ${pad(at.getHours())}:${pad(at.getMinutes())} (${why})`];
}

function loadLines(status: StatusGetOutput): string[] {
  return status.load === undefined
    ? []
    : [formatLoadLine(status.load, Math.ceil(status.load.ageMs / 1000))];
}

function historyLines(history: StatusGetOutput["history"]): string[] {
  if (history === undefined) return [];
  const lines: string[] = [];
  if (!history.writing) {
    lines.push("History: the event history is not being written; see daemon.log.");
  }
  if (history.setAsideAt !== undefined) {
    lines.push(
      `History: the event history was damaged and set aside at ${formatLocalMinute(history.setAsideAt)}; a fresh one was started.`,
    );
  }
  if (history.rebuiltAt !== undefined) {
    lines.push(
      `History: figures were rebuilt from the event history at ${formatLocalMinute(history.rebuiltAt)}.`,
    );
  }
  if (history.rebuildFailed === true) {
    lines.push("History: figures could not be rebuilt; see daemon.log.");
  }
  return lines;
}

function formatLocalMinute(epochMs: number): string {
  const at = new Date(epochMs);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export function consoleLines(daemon: StatusGetOutput["daemon"]): string[] {
  return daemon.consoleUrl === undefined ? [] : [`Console: ${esc(daemon.consoleUrl)}`];
}

/** why: the role's service as `daemon status --json` prints it, and `serviceLine` renders it. */
export type ServiceReport = ServiceState & {
  readonly manager: ServiceManagerName;
  readonly name: string;
  /** why: ADR 0138 §9: absent for a service whose Node cannot be read, and on Linux and Windows. */
  readonly nodeVersion?: string;
  /** why: #2788: present only when the service runs an older Node of the command's major. */
  readonly outdatedNode?: OutdatedNode;
};

export function serviceLine(service: ServiceReport, installCommand: string): string {
  if (service.state === "not-installed") return "Service: not installed";
  const kind = "atBoot" in service && service.atBoot === true ? " at boot" : "";
  const node = service.nodeVersion === undefined ? "" : `, Node ${esc(service.nodeVersion)}`;
  const who = `(${service.manager}${kind}, ${service.name}${node})`;
  if (service.state === "broken") {
    return `Service: broken ${who}: ${gonePaths(service.missing)}; run ${installCommand}`;
  }
  if (service.state === "installed") return `Service: installed ${who}`;
  return `Service: not loaded ${who}: commands start the daemon without it`;
}

function gatewayLines(gateway: StatusGetOutput["gateway"]): string[] {
  if (gateway === undefined) return [];
  const reason = gateway.reason === undefined ? "" : `: ${esc(gateway.reason)}`;
  return [`Gateway: ${esc(gateway.state)}${reason}`];
}

function daemonLines(status: StatusGetOutput, cliVersion: string | undefined): string[] {
  const { daemon, gateway } = status;
  const { update, lastUpdateFailure, latestVersion } = daemon;
  const available =
    latestVersion !== null && isNewerVersion(latestVersion, daemon.version)
      ? ` (${esc(latestVersion)} available)`
      : "";
  return [
    `Daemon: ${esc(daemon.health)} (${esc(daemon.mode)})`,
    `Simlock: ${esc(daemon.version)}${available}`,
    ...(cliVersion === undefined ? [] : [`CLI: ${esc(cliVersion)}`]),
    ...gatewayLines(gateway),
    ...(update === null
      ? []
      : [
          `Updating to ${esc(update.to)}: ${
            update.stage === "waiting"
              ? `waiting for ${update.leases} ${update.leases === 1 ? "lease" : "leases"}`
              : update.stage
          }`,
        ]),
    ...(lastUpdateFailure === null
      ? []
      : [
          `Last update failed (${esc(lastUpdateFailure.stage)}): ${esc(lastUpdateFailure.message)}`,
        ]),
    ...autoUpdateLines(daemon.autoUpdate),
    ...consoleLines(daemon),
  ];
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function formatMinAge(minAgeMs: number): string {
  if (minAgeMs === 0) return "any release age";
  const unit = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
  const age =
    minAgeMs % DAY_MS === 0
      ? unit(minAgeMs / DAY_MS, "day")
      : unit(Math.ceil(minAgeMs / HOUR_MS), "hour");
  return `releases at least ${age} old`;
}

function rolloutState(
  worker: NonNullable<UpdateStatusOutput["rollout"]>["workers"][number],
  now: number,
): string {
  const minutes = (at: number | undefined): number => Math.floor((now - (at ?? now)) / 60_000);
  const leases = worker.leases ?? 0;
  switch (worker.state) {
    case "held":
      return leases > 0
        ? `waiting for ${leases} ${leases === 1 ? "lease" : "leases"} (held ${minutes(worker.heldAt)} min)`
        : `held ${minutes(worker.heldAt)} min`;
    case "sent":
      return `sent ${minutes(worker.sentAt)} min ago`;
    case "skipped":
      return `skipped (${worker.skipReason ?? "unknown"})`;
    default:
      return worker.state;
  }
}

/** why: ADR 0125 §11: `update status` and the three commands that answer it print the policy line `status` prints, then the rollout; `resumeCommand` is how this operator reaches the gateway. */
export function updateStatusLines(
  output: UpdateStatusOutput,
  now: number,
  resumeCommand: string,
): string[] {
  const { autoUpdate, rollout } = output;
  if (rollout === null) return autoUpdateLines(autoUpdate);
  const counted = rollout.workers.filter(
    (worker) => worker.state !== "drained" && worker.state !== "ahead",
  );
  const done = counted.filter((worker) => worker.state === "done").length;
  const header =
    rollout.halted !== null
      ? `halted: ${esc(rollout.halted.message)}`
      : rollout.step === "done"
        ? "done"
        : `${rollout.step}, ${done} of ${counted.length} done`;
  return [
    ...autoUpdateLines({ ...autoUpdate, halted: null }),
    `Rollout to ${esc(rollout.to)}: ${header}`,
    ...rollout.workers.map(
      (worker) =>
        `  ${esc(worker.workerId)}  ${worker.label === undefined ? "" : `${esc(worker.label)}  `}${esc(worker.version)}  ${rolloutState(worker, now)}`,
    ),
    ...(rollout.halted === null ? [] : [`Run ${resumeCommand} to try again.`]),
  ];
}

function autoUpdateLines(
  autoUpdate: NonNullable<StatusGetOutput["daemon"]["autoUpdate"]> | undefined,
): string[] {
  if (autoUpdate === undefined) return [];
  const { halted, lastSkip, lastUpdate, managedBy, paused, policy } = autoUpdate;
  const policyText = `${policy}, ${autoUpdate.window === null ? "any time" : esc(autoUpdate.window)}, ${formatMinAge(autoUpdate.minAgeMs)}`;
  const state =
    managedBy === "gateway"
      ? "managed by the gateway"
      : policy === "off"
        ? "off"
        : paused
          ? `paused (${policyText})`
          : policyText;
  return [
    `Automatic updates: ${state}`,
    ...(halted === null ? [] : [`Automatic updates halted: ${esc(halted.message)}`]),
    ...(lastUpdate === null
      ? []
      : [
          `Last automatic update: ${esc(lastUpdate.from)} to ${esc(lastUpdate.to)}, ${formatLocalMinute(lastUpdate.at)}`,
        ]),
    ...(lastSkip === null
      ? []
      : [`Automatic update skipped (${lastSkip.reason}): ${esc(lastSkip.message)}`]),
  ];
}

/** why: a running device's CPU now and first minute, each only when it has the figure. */
function cpuMarkers(
  cpu: NonNullable<StatusGetOutput["devices"]>[number]["cpu"],
): (string | undefined)[] {
  return [
    cpu?.cores === undefined ? undefined : `CPU ${cpu.cores.toFixed(1)} cores`,
    cpu?.firstMinuteSeconds === undefined
      ? undefined
      : `first minute ${Math.round(cpu.firstMinuteSeconds)} CPU-seconds`,
  ];
}

// fallow-ignore-next-line complexity -- stable human status rendering is intentionally a single formatter.
export function formatStatus(status: StatusGetOutput, now: number, cliVersion?: string): string {
  const { capacity, daemon, devices, host, installs, leases, queueDepth, workers } = status;
  if (
    capacity === undefined ||
    devices === undefined ||
    leases === undefined ||
    queueDepth === undefined
  ) {
    return [
      ...daemonLines(status, cliVersion),
      `Host: ${formatHost(host)}`,
      ...loadLines(status),
      "Devices, leases and capacity appear once startup finishes.",
    ].join("\n");
  }
  const globalLine = `Running global: ${capacity.global.running} + ${capacity.global.reserved} reserved/${capacity.global.maxRunning}, warm ${capacity.global.warm}${capacity.global.overLimit ? " (over limit)" : ""}`;
  const capacityLines = PLATFORMS.filter((platform) => !absentPlatform(capacity[platform])).map(
    (platform) => {
      const usage = capacity[platform];
      return `Capacity ${platform}: managed ${usage.used}/${usage.limit}, running ${usage.running} + ${usage.reserved} reserved/${usage.maxRunning}, warm ${usage.warm}${usage.overLimit ? " (over limit)" : ""}${usage.atRamBudget ? " (at RAM budget)" : ""}`;
    },
  );
  const ramBudget = capacity.ramBudget;
  const ramLines =
    ramBudget === undefined
      ? []
      : [
          `RAM budget: ${formatGibibytes(ramBudget.usedBytes)}/${formatGibibytes(ramBudget.limitBytes)} used${ramBudget.overLimit ? " (over limit)" : ""}`,
        ];
  const workerLines =
    workers === undefined
      ? []
      : [formatWorkers(workers, { now }), ""].filter((line) => line !== "");
  const warmPoolLines =
    status.warmPool === undefined || daemon.mode === "gateway"
      ? []
      : formatWarmPool(status.warmPool, capacity);
  const deviceLines = devices.map((device) => {
    const markers = [
      device.foreignStateDetectedAt === undefined ? undefined : "foreign state change",
      device.foreignProvenanceDetectedAt === undefined ? undefined : "foreign provenance change",
      device.state === "quarantined" ? quarantineMarker(device) : undefined,
      device.transitionAgeMs === undefined
        ? undefined
        : `mid-transition ${device.transitionAgeMs}ms`,
      device.stalled === true ? "stalled" : undefined,
      ...cpuMarkers(device.cpu),
    ].filter((marker) => marker !== undefined);
    const suffix = markers.length === 0 ? "" : ` (${markers.join(", ")})`;
    const where = device.workerId === undefined ? "" : ` on ${esc(device.workerId)}`;
    return `Device ${esc(device.id)}${where}: ${stateLabel(device)}, ${deviceKind(device)}${tagsOf(device.tags)}${suffix}`;
  });
  const leaseLines = leases.map(
    (lease) =>
      `Lease ${esc(lease.id)}: ${esc(lease.requesterId)}${lease.workerId === undefined ? "" : ` on ${esc(lease.workerId)}`}${lease.runId === undefined ? "" : `, run ${esc(lease.runId)}`}${lease.label === undefined ? "" : `, label ${esc(lease.label)}`} since ${lease.grantedAt}, last renewed ${lease.lastRenewedAt}${lease.lastUsedAt === undefined ? "" : `, last used ${lease.lastUsedAt}`}${lease.inUse === true ? ", in use" : ""}${lease.idleDeadline === undefined ? "" : `, idle end ${lease.idleDeadline}`}`,
  );
  const waitingLines =
    status.waiting === undefined || status.waiting.length === 0
      ? []
      : [
          formatWaitingRequests(
            status.waiting,
            now,
            new Map((workers ?? []).map((worker) => [worker.id, worker.label])),
          ),
        ];
  return [
    ...daemonLines(status, cliVersion),
    `Host: ${formatHost(host)}`,
    ...loadLines(status),
    ...memoryPressureLines(status),
    ...historyLines(status.history),
    globalLine,
    ...capacityLines,
    ...ramLines,
    ...warmPoolLines,
    ...capabilityLines(status.capabilities),
    ...workerLines,
    ...deviceLines,
    ...leaseLines,
    ...(installs ?? []).map((install) => formatInstall(install, now)),
    `Queue depth: ${queueDepth}`,
    ...waitingLines,
  ].join("\n");
}

/** why: a worker's optional modules and tags, one line each with its state, as `configuration.mdx` says `simlock status` lists them. */
function capabilityLines(capabilities: StatusGetOutput["capabilities"]): string[] {
  return (capabilities ?? []).map(
    (entry) =>
      `Capability ${esc(entry.name)}: ${entry.state}${entry.state === "unavailable" ? ` (${esc(entry.reason ?? "unknown")})` : ""}`,
  );
}

function stateLabel(device: NonNullable<StatusGetOutput["devices"]>[number]): string {
  return device.state === "absent" && device.absentReason !== undefined
    ? `absent (${esc(device.absentReason)})`
    : device.state;
}

/** why: ADR 0092 §1: a phone's tags follow its kind on every line that names it; none prints nothing. */
function tagsOf(tags: readonly string[] | undefined): string {
  return tags === undefined || tags.length === 0 ? "" : `, tags ${tags.map(esc).join(", ")}`;
}

function deviceKind(device: NonNullable<StatusGetOutput["devices"]>[number]): string {
  if (device.physical) return `physical ${String(device.class)}`;
  const baseline =
    device.spec.baseline === undefined
      ? ""
      : `, baseline ${esc(device.spec.baseline.name)} v${device.spec.baseline.version}`;
  return `mode ${esc(String(device.mode))}, serves default mode: ${device.servesDefaultMode ? "yes" : "no"}${baseline}`;
}

const PLATFORMS = ["ios", "android"] as const;

/** why: a worker with no driver for a platform reports 0 devices and 0 running slots for it (#1689); it has no line. */
function absentPlatform(usage: { readonly limit: number; readonly maxRunning: number }): boolean {
  return usage.limit === 0 && usage.maxRunning === 0;
}

function formatWarmPool(
  warmPool: NonNullable<StatusGetOutput["warmPool"]>,
  capacity: NonNullable<StatusGetOutput["capacity"]>,
): string[] {
  const { enabled, reserveRunning, targets } = warmPool;
  const reserve = PLATFORMS.filter((platform) => !absentPlatform(capacity[platform]))
    .map((platform) => `${platform} ${reserveRunning[platform]}`)
    .join(" ");
  return [
    `warm pool: ${enabled ? "enabled" : "disabled"}${reserve === "" ? "" : `, reserve ${reserve}`}`,
    ...targets.map((target) => {
      const name = esc(
        [
          target.model,
          target.osVersion,
          target.mode,
          target.imageTag,
          target.baseline === undefined ? undefined : `baseline ${target.baseline}`,
        ]
          .filter((part) => part !== undefined)
          .join(" / "),
      );
      const short = target.short === undefined ? "" : `  short: ${esc(target.short)}`;
      return `  ${name}   ${esc(target.origin)}   wanted ${target.count}  ready ${target.ready}  booting ${target.booting}${short}`;
    }),
  ];
}

function quarantineMarker(device: NonNullable<StatusGetOutput["devices"]>[number]): string {
  const attempts = device.quarantineAttempts ?? 0;
  const nextRetryAt =
    device.quarantineNextRetryAt === undefined
      ? ""
      : `, next retry at ${device.quarantineNextRetryAt}`;
  const cause = device.quarantineCause;
  return `purge retry ${attempts}${nextRetryAt}${cause === undefined ? "" : `; ${quarantineCauseText(cause)}`}`;
}

function quarantineCauseText(cause: {
  readonly kind: "purge-failed" | "shutdown-failed" | "delete-failed" | "stalled";
  readonly stalledState?: string | undefined;
  readonly message?: string | undefined;
}): string {
  if (cause.kind === "stalled") return `stalled while ${esc(cause.stalledState ?? "")}`;
  const text = cause.kind.replace("-", " ");
  return cause.message === undefined ? text : `${text}: ${esc(cause.message)}`;
}

/** why: sizes in the baseline lines are decimal, the way a disk is sold: GB from 10^9 bytes, MB below. */
function baselineSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

function baselineSpec(baseline: BaselineEntry, withSize = true): string {
  const system = baseline.platform === "ios" ? "iOS" : "Android";
  const tag = baseline.imageTag === undefined ? "" : ` (${baseline.imageTag})`;
  const size =
    !withSize || baseline.sizeBytes === undefined ? "" : `, ${baselineSize(baseline.sizeBytes)}`;
  return `${baseline.platform} ${baseline.model}, ${system} ${baseline.osVersion}${tag}, ${baseline.mode}${size}`;
}

/** why: the `Baselines:` line of `worker list`: each baseline's name, version and spec, `stale` marked, in the order the worker lists them. */
function workerBaselinesLine(worker: WorkerView): string {
  if (worker.baselines === undefined) return "";
  const entries = worker.baselines.map(
    (baseline) =>
      `${esc(baseline.name)} v${String(baseline.version)}: ${esc(baselineSpec(baseline, false))}${baseline.staleReason === undefined ? "" : ", stale"}`,
  );
  return `\n  Baselines: ${entries.length === 0 ? "none" : entries.join("; ")}`;
}

export function baselineSavedLine(saved: BaselineSaveOutput): string {
  const { baseline } = saved;
  return `Saved baseline ${baseline.name} v${String(baseline.version)}: ${baselineSpec(baseline)}. Lease ${saved.leaseId} ended.\n`;
}

const BASELINE_COLUMNS = [
  "NAME",
  "VERSION",
  "PLATFORM",
  "MODEL",
  "OS",
  "MODE",
  "IMAGE",
  "SIZE",
  "SAVED",
  "NOTE",
] as const;

/** why: the list an operator reads: one row per baseline, its stale reason on its own line under it; a gateway's puts the worker first. */
export function baselineTable(
  baselines: readonly BaselineEntry[],
  { gateway }: { readonly gateway: boolean },
): string {
  if (baselines.length === 0) {
    return gateway ? "No baselines on any worker.\n" : "No baselines on this worker.\n";
  }
  const columns = gateway ? (["WORKER", ...BASELINE_COLUMNS] as const) : BASELINE_COLUMNS;
  const rows = baselines.map((baseline) => [
    ...(gateway ? [baseline.workerId ?? ""] : []),
    baseline.name,
    String(baseline.version),
    baseline.platform,
    baseline.model,
    baseline.osVersion,
    baseline.mode,
    baseline.imageTag ?? "-",
    baseline.sizeBytes === undefined ? "-" : baselineSize(baseline.sizeBytes),
    formatLocalMinute(Date.parse(baseline.savedAt)),
    baseline.note ?? "",
  ]);
  const widths = columns.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  const lines = [line(columns)];
  for (const [index, row] of rows.entries()) {
    lines.push(line(row));
    const reason = baselines[index]?.staleReason;
    if (reason !== undefined) lines.push(`  stale: ${reason}`);
  }
  return `${lines.join("\n")}\n`;
}

export function baselineRemovedLine(removed: BaselineRemoveOutput, workerId?: string): string {
  const versions = removed.versions.map((version) => `v${String(version)}`).join(", ");
  const count = removed.deletedDevices.length;
  const devices =
    count === 0
      ? ""
      : ` Deleted ${String(count)} idle ${count === 1 ? "device" : "devices"} made from it.`;
  const from = workerId === undefined ? "" : ` from ${esc(workerId)}`;
  return `Removed baseline ${removed.name} ${versions}${from}.${devices}\n`;
}
