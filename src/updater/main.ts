import { fileURLToPath } from "node:url";

import { daemonDataDirectory, NodeNpmCli, resolveSimlockHome } from "../ports/service/index.js";
import { NodeFilesystem } from "../ports/filesystem/index.js";
import { NodeProcessRunner } from "../ports/process/index.js";
import { NodeProcessSupervisor } from "../ports/supervision/index.js";
import { SystemClock } from "../ports/clock/index.js";
// why: every import here is static, so the whole updater is in memory before the install replaces its files on disk.
import { createDaemonProbe, parseUpdaterArgs, runUpdater, type UpdaterArguments } from "./index.js";
import { errorMessage } from "../shared/error-message/index.js";

function describe(error: unknown): string {
  return errorMessage(error);
}

async function update(args: UpdaterArguments): Promise<number> {
  const filesystem = new NodeFilesystem({ processRunner: new NodeProcessRunner() });
  const simlockHome = resolveSimlockHome(process.env);
  const dataDirectory = daemonDataDirectory(simlockHome, args.role);
  const processes = new NodeProcessRunner();
  const { withWorker, ...given } = args;
  // why: ADR 0125 §10: the worker of the gateway's install is a daemon of the same user, in the worker role's folder of the same home.
  const workerDirectory = daemonDataDirectory(resolveSimlockHome(process.env), "worker");
  return runUpdater({
    ...given,
    ...(withWorker === true
      ? {
          withWorker: {
            probe: createDaemonProbe({ dataDirectory: workerDirectory, filesystem }),
            dataDirectory: workerDirectory,
          },
        }
      : {}),
    npm: new NodeNpmCli({ runner: new NodeProcessRunner(), filesystem, dataDirectory }),
    probe: createDaemonProbe({ dataDirectory, filesystem }),
    processes,
    supervisor: new NodeProcessSupervisor({ platform: process.platform, processRunner: processes }),
    filesystem,
    clock: new SystemClock(),
    packageRoot: fileURLToPath(new URL("../../", import.meta.url)),
    dataDirectory,
    simlockHome,
    ownPid: process.pid,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}

async function main(): Promise<number> {
  try {
    return await update(parseUpdaterArgs(process.argv.slice(2)));
  } catch (error: unknown) {
    process.stderr.write(`updater failed: ${describe(error)}\n`);
    return 1;
  }
}

process.exitCode = await main();
// why: a probe call that timed out can leave its socket open, and that handle must not keep the updater alive.
process.exit();
