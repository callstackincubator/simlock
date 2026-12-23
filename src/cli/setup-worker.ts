// why: what `simlock setup` reads and changes of a worker, asked or by flags. The two differ only in
// who answers, so the order of a change (compare, write, start again) is written once, here.
import { isAbsolute, join, resolve } from "node:path";

import type { StatusGetOutput } from "../admin/index.js";
import {
  ServiceFailedError,
  type ServiceDefinition,
  type ServiceInstallOptions,
  type SudoApproval,
} from "../ports/service/index.js";
import { connectDaemonClient } from "./connect.js";
import {
  atBootAccount,
  outlivesDaemon,
  refuseWhileUpdating,
  serviceAccess,
  startDaemon,
  stopRunningDaemon,
  type ServiceAccess,
} from "./daemon-service.js";
import { asDaemonRefusal } from "./errors.js";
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
  /** why: false when the service is there but would not start a worker, so the same answer still has something to do. */
  readonly sound: boolean;
  /** why: whether a worker ever ran here, so that starting only when needed is an answer and not just what a new machine does. */
  readonly used: boolean;
  readonly running: boolean;
  /** why: what a restart would break off; setup then changes neither the worker nor its service. */
  readonly busy: string | undefined;
  readonly changes: readonly FolderChange[];
  /** why: the service to write: what the installed one saved, with the changed folders. */
  readonly definition: ServiceDefinition;
}

export function workerAccess({ environment }: CommandContext): ServiceAccess {
  return serviceAccess(environment, "setup --as worker");
}

function counted(count: number, one: string): string {
  return `${String(count)} ${one}${count === 1 ? "" : "s"}`;
}

function busyReason({ daemon, installs, leases, queueDepth }: StatusGetOutput): string | undefined {
  if (daemon.health !== "running" || leases === undefined) return `it is ${daemon.health}`;
  if (leases.length > 0) {
    return `it holds ${counted(leases.length, "lease")}: ${leases.map(({ id }) => id).join(", ")}`;
  }
  if (queueDepth !== undefined && queueDepth > 0) {
    return `${counted(queueDepth, "request")} for a device waits in its queue`;
  }
  if (installs !== undefined && installs.length > 0) return "it installs a runtime or an image";
  return outlivesDaemon(daemon.update) ? `it updates to ${daemon.update.to}` : undefined;
}

async function readWorker(
  context: CommandContext,
): Promise<{ readonly running: boolean; readonly busy?: string | undefined }> {
  const { environment, token } = context;
  try {
    const client = await connectDaemonClient(environment, token, { launch: false });
    try {
      return { running: true, busy: busyReason(await client.getStatus()) };
    } finally {
      await client.close();
    }
  } catch (error: unknown) {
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

export async function readPlan(context: CommandContext): Promise<WorkerPlan> {
  const { environment } = context;
  const { definition: current, manager } = workerAccess(context);
  const fresh = await current();
  const worker = await readWorker(context);
  const state = await manager.state(fresh);
  const saved = await manager.saved(fresh);
  const changes =
    saved === undefined ? [] : await folderChanges(context, fresh.environment, saved.environment);
  const written = saved === undefined ? {} : Object.fromEntries(changes.map((c) => [c.name, c.to]));
  return {
    start:
      state.state === "not-installed"
        ? "never"
        : (await manager.isAtBoot(fresh))
          ? "boot"
          : "login",
    sound: state.state === "installed" || state.state === "not-installed",
    used:
      worker.running ||
      (await environment.filesystem.exists(
        join(environment.daemonHome.dataDirectory, "instance.json"),
      )),
    running: worker.running,
    busy: worker.busy,
    changes,
    definition: {
      ...fresh,
      // why: only `daemon install` moves a service to another Node (ADR 0138 §2), but one whose Node is gone has nothing to keep.
      ...(saved === undefined || state.state === "broken"
        ? {}
        : { command: saved.command, args: saved.args }),
      environment: {
        ...(saved?.environment ?? fresh.environment),
        ...written,
        SIMLOCK_HOME: fresh.environment.SIMLOCK_HOME ?? "",
      },
    },
  };
}

export function busyMessage(busy: string): string {
  return `The worker was not restarted and its service was not changed: ${busy}. Run setup again when that has ended.`;
}

async function refuseWhileBusy(context: CommandContext): Promise<void> {
  const { busy } = await readWorker(context);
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

/** why: the password and every refusal come here, while the worker still runs and the service is as it was. */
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
  if (start === "never") await refuseWhileUpdating(context);
  await refuseWhileBusy(context);
  await stopRunningDaemon(context.environment, context.token);
  try {
    if (start === "never") await manager.uninstall(definition, options);
    else await manager.install(definition, options);
  } catch (error: unknown) {
    // why: the worker ran before this step, and the reason to report is the step's own.
    await startDaemon(context).catch(() => undefined);
    throw error;
  }
  if (start !== "never") await startDaemon(context);
}

function oldFolders(changes: readonly FolderChange[]): string {
  const named = changes.map(({ from, name, to }) =>
    from === undefined
      ? `${name} is not set there, and is ${to} here`
      : `${name} is ${from}, not ${to}`,
  );
  return `the service still uses the old folder: ${named.join("; ")}`;
}

/** why: a worker looks for its tools only when it starts, so it starts again before anyone asks it what this machine has. */
export async function refreshWorker(
  context: CommandContext,
  plan: WorkerPlan,
  options: { readonly writeFolders: boolean; readonly approval: SudoApproval },
): Promise<StepResult> {
  const { busy, changes } = plan;
  if (busy !== undefined) {
    const old = changes.length === 0 ? "" : ` Also, ${oldFolders(changes)}.`;
    return {
      outcome: "skipped",
      reason: `The worker was not restarted, so its answer may be old: ${busy}.${old}`,
    };
  }
  if (changes.length > 0 && options.writeFolders) {
    await changeStart(context, plan, plan.start, options.approval);
    return { outcome: "done" };
  }
  if (plan.running) await stopRunningDaemon(context.environment, context.token);
  await startDaemon(context);
  if (changes.length > 0) {
    const reason = `${oldFolders(changes)}. To write it: simlock ${START_AT_BOOT}`;
    return { outcome: "skipped", reason: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}` };
  }
  return { outcome: plan.running ? "unchanged" : "done" };
}
