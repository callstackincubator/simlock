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
  const dataDirectory = daemonDataDirectory(resolveSimlockHome(process.env), args.role);
  const processes = new NodeProcessRunner();
  return runUpdater({
    ...args,
    updaterPid: process.pid,
    npm: new NodeNpmCli({ runner: new NodeProcessRunner(), filesystem, dataDirectory }),
    probe: createDaemonProbe({ dataDirectory, filesystem }),
    processes,
    supervisor: new NodeProcessSupervisor({ platform: process.platform, processRunner: processes }),
    filesystem,
    clock: new SystemClock(),
    packageRoot: fileURLToPath(new URL("../../", import.meta.url)),
    dataDirectory,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}

// why: the pipe breaks when the daemon that reads it stops during the install; unheard, that error would end the updater before it finishes the install and removes its record.
process.stdout.on("error", () => undefined);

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
