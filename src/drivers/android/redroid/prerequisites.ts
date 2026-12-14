import { BackendRejectedError, type MissingPrerequisite } from "../../../driver-api/index.js";
import type { ProcessRunner } from "../../../ports/process/index.js";
import { Docker, verifyEngine } from "./docker.js";

export interface RedroidPrerequisitesOptions {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly docker: { readonly context?: string | undefined; readonly host?: string | undefined };
  /** why: the fix for binder differs where the engine runs: on Linux the host's kernel, on a Mac the Colima VM's. */
  readonly hostPlatform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
}

const BINDER_LIMIT_SECONDS = 120;
const BINDER_PACKAGES = "apt-get install -y linux-modules-extra-$(uname -r)";
const BINDER_MODULE = "modprobe binder_linux devices=binder,hwbinder,vndbinder";
const BINDER_CHECK = "docker run --rm alpine:3.20 grep -w binder /proc/filesystems";

/** why: I13: the engine's own refusal (`verifyEngine` throws the reasons ADR 0102 §7 lists) as the finding that names it and its fix. */
function engineFinding(error: BackendRejectedError): MissingPrerequisite | undefined {
  const byReason: Partial<Record<BackendRejectedError["reason"], MissingPrerequisite>> = {
    "context-missing": {
      message: `the Docker context is not found: ${error.message}`,
      prerequisite: "redroid-context-missing",
      remedy:
        "Set `android.redroid.context` to a name `docker context ls` lists, or leave the setting out.",
    },
    "docker-missing": {
      message: "docker was not found on the PATH, so no Redroid device can boot",
      prerequisite: "redroid-docker-missing",
      remedy:
        "Install Docker (on a Mac, `brew install colima docker`) and put `docker` on the PATH.",
    },
    "engine-not-linux": {
      message: `${error.message}, so no Redroid device can boot`,
      prerequisite: "redroid-engine-not-linux",
      remedy:
        "Point `android.redroid.context` at a Linux engine, such as Colima's (`colima start`).",
    },
    "engine-unreachable": {
      message: `the Docker engine does not answer: ${error.message}`,
      prerequisite: "redroid-engine-unreachable",
      remedy: "Start the engine: `colima start` on a Mac, `sudo systemctl start docker` on Linux.",
    },
  };
  return byReason[error.reason];
}

function binderUnknown(reason: string): MissingPrerequisite {
  return {
    message: `could not check binder: ${reason}`,
    prerequisite: "redroid-binder-unknown",
    remedy: `The check runs \`${BINDER_CHECK}\`, which pulls alpine:3.20 (about 4 MB) once: run it yourself, and look at what it prints.`,
  };
}

/** why: I13: what keeps Redroid from booting on the worker's Docker engine, each with its fix; a first finding that is the engine's stops the check, since binder is read through that engine. */
export async function missingRedroidPrerequisites(
  options: RedroidPrerequisitesOptions,
): Promise<readonly MissingPrerequisite[]> {
  const docker = new Docker({
    baseEnv: options.baseEnv,
    context: options.docker.context,
    host: options.docker.host,
    processRunner: options.processRunner,
  });
  try {
    await verifyEngine(docker);
    const result = await docker.run([
      "run",
      "--rm",
      "alpine:3.20",
      "grep",
      "-w",
      "binder",
      "/proc/filesystems",
    ]);
    if (result.endedBy === "timeout") {
      return [binderUnknown(`it did not finish within ${String(BINDER_LIMIT_SECONDS)} s`)];
    }
    if (result.code === 0) return [];
    const firstLine = result.stderr.trim().split("\n")[0] ?? "";
    // why: `docker run` exits with the container's code and grep's is 1 for no match, whatever the pull printed to stderr before it; docker's own failures are 125 and above.
    if (result.code === 1) {
      const remedy =
        options.hostPlatform === "linux"
          ? `sudo ${BINDER_PACKAGES} && sudo ${BINDER_MODULE}`
          : `colima ssh -- sudo sh -c '${BINDER_PACKAGES}' && colima ssh -- sudo ${BINDER_MODULE}`;
      return [
        {
          message: "the Docker engine's kernel has no binder, so no Redroid device can boot",
          prerequisite: "redroid-binder-missing",
          remedy,
        },
      ];
    }
    return [
      binderUnknown(firstLine === "" ? `docker run exited ${String(result.code)}` : firstLine),
    ];
  } catch (error: unknown) {
    const finding = error instanceof BackendRejectedError ? engineFinding(error) : undefined;
    if (finding === undefined) throw error;
    return [finding];
  }
}
