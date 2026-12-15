import {
  BackendRejectedError,
  DriverCrashError,
  DriverTimeoutError,
} from "../../../driver-api/index.js";
import {
  ProcessSpawnError,
  type ProcessResult,
  type ProcessRunner,
} from "../../../ports/process/index.js";

/** why: B36: what the docker CLI prints when the engine behind its socket, host or context does not answer: Docker 28 ("Cannot connect to the Docker daemon at ..."), Docker 29 ("failed to connect to the docker API at ...", for a unix socket or tcp) and the Windows pipe; a socket the user may not open ("permission denied while trying to connect to the Docker daemon socket") and a `--context` that does not exist ("context not found") are as unusable. */
const ENGINE_DOWN =
  /Cannot connect to the Docker daemon|failed to connect to the docker API|error during connect|daemon running\?|context not found|permission denied while trying to connect to the Docker/i;

/** why: `docker image inspect` of an image the engine does not hold exits 1 and says so, in Docker 28 and 29. */
export const NO_SUCH_IMAGE = /No such image/i;

/** why: I7: each docker verb waits as long as its table row says; `image` (the install check) takes a read's bound. */
type DockerVerb = "create" | "image" | "info" | "inspect" | "ps" | "rm" | "run" | "start" | "stop";

const DOCKER_TIMEOUT_MS: Readonly<Record<DockerVerb, number>> = {
  create: 30_000,
  image: 30_000,
  info: 10_000,
  inspect: 30_000,
  ps: 30_000,
  rm: 30_000,
  // why: I13: the binder check pulls `alpine:3.20` before it runs, so it is bounded at 120 s, the pull included.
  run: 120_000,
  start: 30_000,
  stop: 15_000,
};

/** why: I7: one row per container, the same for the port allocator and the device listing. */
export const CONTAINER_LIST_FORMAT =
  '{{.Names}} {{.State}} {{.Label "simlock.device"}} {{.Label "simlock.port"}}';

export interface ContainerRow {
  readonly name: string;
  readonly state: string;
  readonly deviceId: string;
  readonly port: number;
}

export interface DockerOptions {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly context?: string | undefined;
  readonly host?: string | undefined;
  readonly processRunner: ProcessRunner;
}

/** why: every docker call goes through the process port, aimed at the operator's engine (`--context`, or `DOCKER_HOST`). */
export class Docker {
  readonly #options: DockerOptions;

  constructor(options: DockerOptions) {
    this.#options = options;
  }

  /** why: I7: the arguments and environment that aim one docker call at the operator's engine, for `run` and for a pull that streams its output. */
  aimed(args: readonly string[]): {
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  } {
    const { baseEnv, context, host } = this.#options;
    return {
      args: context === undefined ? args : ["--context", context, ...args],
      env: host === undefined ? { ...baseEnv } : { ...baseEnv, DOCKER_HOST: host },
    };
  }

  async run(
    args: readonly [DockerVerb, ...string[]],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ProcessResult> {
    const aimed = this.aimed(args);
    let result;
    try {
      result = await this.#options.processRunner.run("docker", aimed.args, {
        env: aimed.env,
        timeoutMs: DOCKER_TIMEOUT_MS[args[0]],
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error: unknown) {
      // why: `docker` gone from the PATH is the same on any verb, so no caller parses a spawn failure.
      if (error instanceof ProcessSpawnError) {
        throw new BackendRejectedError("docker-missing", "docker was not found on the PATH");
      }
      throw error;
    }
    // why: B36: an engine that stopped between two checks is `engine-unreachable` on any verb, so no caller reads its failed answer as a container that is gone or an empty list.
    if (result.code !== 0 && ENGINE_DOWN.test(result.stderr)) {
      const firstLine = result.stderr.trim().split("\n")[0] ?? "";
      throw new BackendRejectedError(
        firstLine.includes("context not found") ? "context-missing" : "engine-unreachable",
        firstLine,
      );
    }
    return result;
  }

  /** why: the containers of every instance on this engine, so a port another instance holds is never handed out twice. */
  async listAll(): Promise<readonly ContainerRow[]> {
    const result = await this.run([
      "ps",
      "-a",
      "--filter",
      "label=simlock.backend=redroid",
      "--format",
      CONTAINER_LIST_FORMAT,
    ]);
    // why: safety rule 8: a failed `ps` lists no port as held, so it must not read as an engine with no containers.
    if (result.code !== 0) {
      throw new DriverCrashError(
        `docker ps failed: ${result.stderr.trim() || "it did not finish"}`,
      );
    }
    return parseContainerRows(result.stdout);
  }

  /** why: I7: an image is installed when `docker image inspect` finds it, and absent when it exits 1 saying "No such image"; any other answer throws. */
  async hasImage(image: string): Promise<boolean> {
    return (await this.imageInfo(image)) !== undefined;
  }

  /** why: I7, I12: the id (the receipt of ADR 0010 §5) and the size of an image on the engine, `undefined` when it holds none. */
  async imageInfo(
    image: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly id: string; readonly sizeBytes: number } | undefined> {
    const result = await this.run(
      ["image", "inspect", image, "--format", "{{.Id}} {{.Size}}"],
      options,
    );
    if (result.code === 1 && NO_SUCH_IMAGE.test(result.stderr)) return undefined;
    // why: safety rule 8: an inspect that failed or timed out says nothing of the image, so it is no proof the engine holds none.
    if (result.endedBy === "timeout") {
      throw new DriverTimeoutError(`docker image inspect ${image} timed out`);
    }
    if (result.code !== 0) {
      throw new DriverCrashError(
        `docker image inspect ${image} failed: ${result.stderr.trim() || "it did not finish"}`,
      );
    }
    const [id = "", size = ""] = result.stdout.trim().split(" ");
    return { id, sizeBytes: Number(size) };
  }
}

/** why: I7: one row per container, the same for the port allocator and the device listing. */
export function parseContainerRows(stdout: string): readonly ContainerRow[] {
  return stdout
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter((fields) => fields.length === 4)
    .map(([name = "", state = "", deviceId = "", port = ""]) => ({
      deviceId,
      name,
      port: Number(port),
      state,
    }));
}

/** why: ADR 0102 §7: the backend runs only while the engine answers as Linux; each way it does not is a reason the operator can act on. */
export async function verifyEngine(docker: Docker): Promise<void> {
  const info = await docker.run(["info", "--format", "{{.OSType}} {{.Architecture}}"]);
  const firstLine = info.stderr.trim().split("\n")[0] ?? "";
  if (info.code !== 0) {
    throw new BackendRejectedError(
      firstLine.includes("context not found") ? "context-missing" : "engine-unreachable",
      firstLine,
    );
  }
  const osType = info.stdout.trim().split(" ")[0] ?? "";
  if (osType !== "linux") {
    throw new BackendRejectedError(
      "engine-not-linux",
      `the Docker engine runs ${osType}, not Linux`,
    );
  }
}
