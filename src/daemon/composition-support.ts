import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "../bus/index.js";
import { type EventHistoryHandle } from "../history/index.js";
import type { Clock } from "../ports/clock/index.js";
import {
  type DaemonRole,
  type NpmCli,
  NodeReleaseCheck,
  NodeUpdaterLauncher,
  type ReleaseCheck,
  daemonDataDirectory,
  resolveDaemonSocketPath,
  resolveSimlockHome,
} from "../ports/service/index.js";
import { type Filesystem, NodeFilesystem } from "../ports/filesystem/index.js";
import { NodeProcessRunner } from "../ports/process/index.js";
import { NodeSqliteOpener } from "../ports/storage/index.js";
import type { HostInfo } from "../ports/host/index.js";
import type { IpcConnector, IpcListenerFactory } from "../ports/link/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";
import type { Logger } from "../ports/logging/index.js";
import { socketHeld } from "../updater/index.js";
import { type UpdateCoordinatorOptions } from "./update-coordinator.js";
import type { Settings } from "./settings.js";
import { storedDatabasesOf } from "./stored-databases.js";
import { type VersionCheck } from "./version-check.js";
import { errorMessage } from "../shared/error-message/index.js";

export interface UpdateOptionsParts {
  readonly clock: Clock;
  readonly dataDirectory: string;
  readonly eventBus: EventBus;
  readonly filesystem: Filesystem;
  readonly ipc: IpcConnector & IpcListenerFactory;
  readonly logger: Logger;
  readonly npm: NpmCli;
  /** why: test-only, in place of the check that asks npm and sigstore. */
  readonly releaseCheck?: ReleaseCheck | undefined;
  readonly role: DaemonRole;
  readonly processSupervisor: ProcessSupervisor;
  readonly settings: Settings;
  /** why: ADR 0147 §6: `update.verify` as it was at the start. */
  readonly verify: boolean;
  readonly version: string;
  readonly versionCheck: VersionCheck;
}

/** why: what an install id hashes (ADR 0125 §10): this machine's name and the package's real path. */
export interface InstallParts {
  readonly hostName: string;
  readonly packageRoot: string;
}

export const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** why: ADR 0125 §10: the install id hashes the real path, so a link to the package and the package itself are one install; a path that cannot be resolved stands for itself, since a daemon must start. */
export async function installFor(
  filesystem: Filesystem,
  hostInfo: HostInfo,
  packageRoot: string,
): Promise<InstallParts> {
  const real = await filesystem.realpath(packageRoot).catch(() => packageRoot);
  return { hostName: hostInfo.hostName(), packageRoot: real };
}

// why: both roles share these; each adds what it holds leases with.
export function updateOptionsFor(
  parts: UpdateOptionsParts,
): Omit<UpdateCoordinatorOptions, "leasing" | "registry"> {
  const { dataDirectory, ipc, role } = parts;
  return {
    clock: parts.clock,
    dataDirectory,
    eventBus: parts.eventBus,
    filesystem: parts.filesystem,
    latestVersion: () => parts.versionCheck.latest(),
    logger: parts.logger,
    launcher: new NodeUpdaterLauncher(),
    databases: storedDatabasesOf({
      dataDirectory,
      workerDirectory: daemonDataDirectory(resolveSimlockHome(), "worker"),
      // why: node:sqlite reads the real disk, so the check for the file never goes through a daemon's injected filesystem
      filesystem: new NodeFilesystem(),
      sqlite: new NodeSqliteOpener(),
      logger: parts.logger,
    }),
    logPath: join(dataDirectory, "daemon.log"),
    npm: parts.npm,
    releaseCheck: parts.verify ? (parts.releaseCheck ?? productionReleaseCheck(parts)) : null,
    otherRoleRunning: () =>
      socketHeld(
        ipc,
        resolveDaemonSocketPath(
          daemonDataDirectory(resolveSimlockHome(), role === "worker" ? "gateway" : "worker"),
        ),
      ),
    packageRoot: PACKAGE_ROOT,
    pid: process.pid,
    role,
    settings: parts.settings,
    simlockHome: resolveSimlockHome(),
    supervisor: parts.processSupervisor,
    version: parts.version,
  };
}

function productionReleaseCheck({ clock, dataDirectory, filesystem }: UpdateOptionsParts) {
  return new NodeReleaseCheck({
    clock,
    dataDirectory,
    filesystem,
    packageRoot: PACKAGE_ROOT,
    // why: the check has 20 seconds in all, so what does not end when asked is killed a second later.
    runner: new NodeProcessRunner({ sigkillGraceMs: 1_000 }),
  });
}

/** why: a history that refuses to start is one a newer simlock wrote or a migration could not fix; the daemon stops rather than run without the figures it promises. The answer never rejects and ends once the stop it asked for has begun, so a caller that reads `stopping` after it sees the refusal. */
export function startHistory(
  history: EventHistoryHandle,
  logger: Logger,
  refused: () => void,
): Promise<void> {
  return history.start().catch((error: unknown) => {
    logger.error("The event history could not start", { message: errorMessage(error) });
    refused();
  });
}

export function stopForRefusedHistory(daemon: { stop(reason: string): Promise<void> }): () => void {
  return () => {
    process.exitCode = 1;
    void daemon.stop("history-refused").catch(() => undefined);
  };
}
