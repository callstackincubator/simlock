// why: what `simlock setup` reads and changes of a worker, asked or by flags. The two differ only in
// who answers, so the order of a change (compare, write, start again) is written once, here.
import { isAbsolute, join, resolve } from "node:path";

import type { StatusGetOutput } from "../admin/index.js";
import {
  ServiceFailedError,
  type ServiceDefinition,
  type SavedDaemon,
  type ServiceInstallOptions,
  type ServiceState,
  type SudoApproval,
} from "../ports/service/index.js";
import { connectDaemonClient } from "./connect.js";
import {
  atBootAccount,
  holdingSignals,
  installService,
  noticeTo,
  outlivesDaemon,
  refuseWhileUpdating,
  serviceAccess,
  startDaemon,
  stopRunningDaemon,
  untilWaitsEnd,
  uninstallService,
  waitForRestartEnd,
  type ServiceAccess,
} from "./daemon-service.js";
import { asDaemonRefusal } from "./errors.js";
import { InterruptedError } from "./interrupted.js";
import { asOtherRelease } from "./other-release.js";
import { errorMessage } from "../shared/error-message/index.js";
import type { CommandContext } from "./tree.js";

export const START_AT_BOOT = "setup --as worker --start-at-boot";

export type Start = "login" | "boot" | "never";
export type Outcome = "done" | "unchanged" | "skipped" | "failed";

export interface StepResult {
  readonly outcome: Outcome;
  readonly reason?: string;
}

/** why: the folders a worker finds its tools through. `PATH` is not one: it differs from shell to shell. */
const TOOL_FOLDERS = ["ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "DEVELOPER_DIR"] as const;

export interface FolderChange {
  readonly name: string;
  readonly from: string | undefined;
  readonly to: string;
}

export interface WorkerPlan {
  readonly start: Start;
  /** why: false when the service is there but would start no worker or two, so the same answer still has something to do. */
  readonly sound: boolean;
  /** why: whether a worker ever ran here, so that starting only when needed is an answer and not just what a new machine does. */
  readonly used: boolean;
  readonly running: boolean;
  /** why: why this machine cannot write the login service that is there now: nobody is at its screen. It stays as it is. */
  readonly unwritable: string | undefined;
  /** why: what a restart would break off; setup then changes neither the worker nor its service. */
  readonly busy: string | undefined;
  readonly changes: readonly FolderChange[];
  /** why: the service to write: what the installed one saved, with the changed folders. */
  readonly definition: ServiceDefinition;
  /** why: what the installed service had, for a retry after it was lost. */
  readonly saved: SavedDaemon | undefined;
}

export function workerAccess({ environment }: CommandContext): ServiceAccess {
  return serviceAccess(environment, "setup --as worker");
}

function counted(count: number, one: string): string {
  return `${String(count)} ${one}${count === 1 ? "" : "s"}`;
}

/** why: `waiting` holds every request with no lease yet, also one whose device is being made or boots, which no depth counts; the depths count what an `agent` session is not shown. */
function openRequests({
  physicalQueueDepth = 0,
  queueDepth = 0,
  waiting = [],
}: StatusGetOutput): number {
  return Math.max(waiting.length, queueDepth + physicalQueueDepth);
}

/** why: a baseline save ends its lease first, so only the device's state shows it. A stalled cleanup ends with a restart and not before. */
function cleansUp({ devices = [] }: StatusGetOutput): boolean {
  return devices.some(({ stalled, state }) => state === "reclaiming" && stalled !== true);
}

function busyReason(status: StatusGetOutput): string | undefined {
  const { daemon, installs = [], leases } = status;
  if (daemon.health !== "running" || leases === undefined) return `it is ${daemon.health}`;
  if (leases.length > 0) {
    return `it holds ${counted(leases.length, "lease")}: ${leases.map(({ id }) => id).join(", ")}`;
  }
  const requests = openRequests(status);
  if (requests > 0) return `it still works on ${counted(requests, "request")} for a device`;
  if (cleansUp(status)) {
    return "it cleans up a device or saves one as a baseline";
  }
  if (installs.length > 0) return "it installs a runtime or an image";
  return outlivesDaemon(daemon.update) ? `it updates to ${daemon.update.to}` : undefined;
}

interface WorkerNow {
  readonly running: boolean;
  readonly busy?: string | undefined;
}

function readWorker(context: CommandContext): Promise<WorkerNow> {
  return untilWaitsEnd(
    context.environment,
    () =>
      "The worker had not answered when the wait for it ended, and was not restarted after that.",
    () => askWorker(context),
  );
}

async function askWorker(context: CommandContext): Promise<WorkerNow> {
  const { environment, token } = context;
  try {
    const client = await connectDaemonClient(environment, token, { launch: false });
    try {
      return { running: true, busy: busyReason(await client.getStatus()) };
    } finally {
      await client.close();
    }
  } catch (error: unknown) {
    if (environment.waitsEnd?.aborted === true) throw error;
    const other = await asOtherRelease(context, error);
    if (other !== undefined) throw other;
    const refusal = (await asDaemonRefusal(error)) as { readonly code: string } | undefined;
    if (refusal !== undefined) return { running: true, busy: `it answered ${refusal.code}` };
    if (!(await environment.isDaemonAbsent(error))) throw error;
    return { running: false };
  }
}

async function folderChanges(
  { environment }: CommandContext,
  now: Readonly<Record<string, string>>,
  saved: Readonly<Record<string, string>>,
): Promise<FolderChange[]> {
  const { filesystem } = environment;
  const changes: FolderChange[] = [];
  for (const name of TOOL_FOLDERS) {
    const to = now[name];
    const from = saved[name];
    if (to === undefined || !isAbsolute(to)) continue;
    if (from !== undefined && resolve(from) === resolve(to)) continue;
    if (!(await filesystem.exists(to))) continue;
    if ((await filesystem.stat(to)).kind === "directory") changes.push({ name, from, to });
  }
  return changes;
}

/** why: only `daemon install` moves a service to another Node (ADR 0138 §2), but one whose Node is gone has nothing to keep. */
function toWrite(
  fresh: ServiceDefinition,
  kept: SavedDaemon | undefined,
  environment: Readonly<Record<string, string>>,
): ServiceDefinition {
  return {
    ...fresh,
    ...(kept === undefined ? {} : { command: kept.command, args: kept.args }),
    environment: { ...environment, SIMLOCK_HOME: fresh.environment.SIMLOCK_HOME ?? "" },
  };
}

function startOf(state: ServiceState): Start {
  if (state.state === "not-installed") return "never";
  return state.atBoot === true ? "boot" : "login";
}

/** why: a login service that is not loaded because nobody is at the screen has nothing wrong with it. */
function starts(state: ServiceState["state"], nobodyThere: boolean): boolean {
  return state === "installed" || (state === "not-loaded" && nobodyThere);
}

export async function readPlan(
  context: CommandContext,
  options: {
    /** why: what a service had that was lost earlier in this run. */
    readonly lost?: SavedDaemon | undefined;
    /** why: the person said no to the new folders, so no later write may bring them in. */
    readonly keepFolders?: boolean;
  } = {},
): Promise<WorkerPlan> {
  const { environment } = context;
  const { definition: current, manager } = workerAccess(context);
  const fresh = await current();
  const worker = await readWorker(context);
  const state = await manager.state(fresh);
  // why: what is there after a failed restore may hold the values that did not work.
  const saved = options.lost ?? (await manager.saved(fresh));
  const changes =
    saved === undefined ? [] : await folderChanges(context, fresh.environment, saved.environment);
  const written =
    options.keepFolders === true ? {} : Object.fromEntries(changes.map((c) => [c.name, c.to]));
  const start = startOf(state);
  const unwritable =
    start === "login" && (changes.length > 0 || state.state === "not-loaded")
      ? (await manager.startChoices(fresh)).atLogin.refused
      : undefined;
  return {
    start,
    sound:
      state.state === "not-installed" ||
      // why: a login service beside a file that starts another one before login is a change that was not undone.
      ((await manager.isAtBoot(fresh)) === (start === "boot") &&
        starts(state.state, unwritable !== undefined)),
    saved,
    unwritable,
    used:
      worker.running ||
      (await environment.filesystem.exists(
        join(environment.daemonHome.dataDirectory, "instance.json"),
      )),
    running: worker.running,
    busy: worker.busy,
    changes,
    definition: toWrite(fresh, state.state === "broken" ? undefined : saved, {
      ...(saved?.environment ?? fresh.environment),
      ...written,
    }),
  };
}

export function busyMessage(busy: string): string {
  return `The worker was not restarted and its service was not changed: ${busy}. Run setup again when that has ended.`;
}

/** why: what a restart would break off now. */
export async function readBusy(context: CommandContext): Promise<string | undefined> {
  return (await readWorker(context)).busy;
}

async function refuseWhileBusy(context: CommandContext): Promise<void> {
  const busy = await readBusy(context);
  if (busy !== undefined) throw new ServiceFailedError(busyMessage(busy));
}

async function installOptions(
  context: CommandContext,
  { definition }: WorkerPlan,
  start: Start,
  approval: SudoApproval,
): Promise<ServiceInstallOptions> {
  if (start !== "boot") return { approval };
  const atBoot = await atBootAccount(workerAccess(context), definition, START_AT_BOOT);
  return { approval, atBoot };
}

/** why: the password and every refusal come here, while the worker still runs. It writes nothing. */
export async function prepareStart(
  context: CommandContext,
  plan: WorkerPlan,
  start: Start,
  approval: SudoApproval,
): Promise<void> {
  const options = await installOptions(context, plan, start, approval);
  await workerAccess(context).manager.prepare(
    plan.definition,
    start === "never" ? "uninstall" : "install",
    options,
  );
}

/** why: a lease or an update may begin while a person types a password, so both are looked for again after it. */
export async function changeStart(
  context: CommandContext,
  plan: WorkerPlan,
  start: Start,
  approval: SudoApproval,
): Promise<void> {
  const { manager } = workerAccess(context);
  const { definition } = plan;
  const options = await installOptions(context, plan, start, approval);
  await refuseWhileBusy(context);
  await prepareStart(context, plan, start, approval);
  const check = async (now: CommandContext): Promise<void> => {
    if (start === "never") await refuseWhileUpdating(now);
    await refuseWhileBusy(now);
  };
  const change = { manager, definition, options, check };
  try {
    await (start === "never" ? uninstallService : installService)(context, change);
  } catch (error: unknown) {
    const other = await asOtherRelease(context, error);
    if (other !== undefined) throw other;
    if (error instanceof ServiceFailedError || error instanceof InterruptedError) throw error;
    // why: a worker that does not start with the new service is a change of the service that failed, and not a machine that was not checked.
    throw new ServiceFailedError(errorMessage(error), { cause: error });
  }
}

/** why: a restart shuts the idle devices down, so it is never left unsaid. */
export const RESTARTED = "The worker was restarted, so it looks for its tools again";

function oldFolders(changes: readonly FolderChange[]): string {
  const named = changes.map(({ from, name, to }) =>
    from === undefined
      ? `${name} is not set there, and is ${to} here`
      : `${name} is ${from}, not ${to}`,
  );
  return `the service still uses the old folder: ${named.join("; ")}`;
}

/** why: what to do for a service that keeps an old folder, by why it keeps it. */
function howToWrite({ start, unwritable }: WorkerPlan): string {
  return start === "login" && unwritable !== undefined
    ? "To write it, log in at the screen and run simlock setup there"
    : `To write it: simlock setup --as worker --start-at-${start}`;
}

function leftAlone(plan: WorkerPlan, busy: string): StepResult {
  const old = plan.changes.length === 0 ? "" : ` Also, ${oldFolders(plan.changes)}.`;
  return {
    outcome: "skipped",
    reason: `The worker was not restarted, so its answer may be old: ${busy}.${old}`,
  };
}

/** why: after a service step that failed. What was there runs again, so it is started only when it does not, and no other restart breaks it. */
export async function lookAtWorker(context: CommandContext): Promise<StepResult> {
  const plan = await readPlan(context);
  if (plan.busy !== undefined) return leftAlone(plan, plan.busy);
  if (!plan.running) {
    await holdingSignals(context.environment, ({ waits }) =>
      startDaemon({ ...context, environment: waits() }),
    );
  }
  if (plan.changes.length === 0) return { outcome: "done" };
  return { outcome: "skipped", reason: `The worker runs, but ${oldFolders(plan.changes)}` };
}

/** why: a worker looks for its tools only when it starts, and no answer of it says what it found then, so it starts again before anyone asks it what this machine has. */
export async function refreshWorker(
  context: CommandContext,
  plan: WorkerPlan,
  options: { readonly writeFolders: boolean; readonly approval: SudoApproval },
): Promise<StepResult> {
  const { busy, changes, running, unwritable } = plan;
  if (busy !== undefined) return leftAlone(plan, busy);
  const restarted = running ? { reason: RESTARTED } : {};
  if (changes.length > 0 && options.writeFolders && unwritable === undefined) {
    await changeStart(context, plan, plan.start, options.approval);
    return { outcome: "done", ...restarted };
  }
  // why: the plan may be as old as a question a person thought about, and a restart that runs brings another daemon.
  await waitForRestartEnd(context.environment);
  const late = await readBusy(context);
  if (late !== undefined) return leftAlone(plan, late);
  await holdingSignals(context.environment, async ({ waits }) => {
    const onWait = noticeTo(context.environment);
    const stopped = running && (await stopRunningDaemon(waits(), context.token, { onWait }));
    await startDaemon({ ...context, environment: waits() }, () =>
      stopped ? "The worker was stopped to restart it. " : "",
    );
  });
  if (changes.length === 0) return { outcome: running ? "unchanged" : "done", ...restarted };
  const first = running ? `${RESTARTED}, but ` : "The worker was started, but ";
  return {
    outcome: "skipped",
    reason: `${first}${oldFolders(changes)}. ${howToWrite(plan)}`,
  };
}
