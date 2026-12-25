import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventBus } from "../bus/index.js";
import { type EventHistoryHandle } from "../history/index.js";
import type { Clock } from "../ports/clock/index.js";
import {
  type DaemonRole,
  type NpmCli,
  NodeUpdaterLauncher,
  daemonDataDirectory,
  resolveDaemonSocketPath,
  resolveSimlockHome,
} from "../ports/service/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { IpcConnector, IpcListenerFactory } from "../ports/link/index.js";
import type { ProcessSupervisor } from "../ports/supervision/index.js";
import type { Logger } from "../ports/logging/index.js";
import { socketHeld } from "../updater/index.js";
import { type UpdateCoordinatorOptions } from "./update-coordinator.js";
import type { Settings } from "./settings.js";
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
  readonly role: DaemonRole;
  readonly processSupervisor: ProcessSupervisor;
  readonly settings: Settings;
  readonly version: string;
  readonly versionCheck: VersionCheck;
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
    logPath: join(dataDirectory, "daemon.log"),
    npm: parts.npm,
    otherRoleRunning: () =>
      socketHeld(
        ipc,
        resolveDaemonSocketPath(
          daemonDataDirectory(resolveSimlockHome(), role === "worker" ? "gateway" : "worker"),
        ),
      ),
    packageRoot: fileURLToPath(new URL("../../", import.meta.url)),
    pid: process.pid,
    role,
    settings: parts.settings,
    simlockHome: resolveSimlockHome(),
    supervisor: parts.processSupervisor,
    version: parts.version,
  };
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
