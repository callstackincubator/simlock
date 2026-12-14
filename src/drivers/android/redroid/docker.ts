import { BackendRejectedError } from "../../../driver-api/index.js";
import type { ProcessResult, ProcessRunner } from "../../../ports/process/index.js";

/** why: B36: what the docker CLI prints when the engine behind its socket, host or context does not answer: Docker 28 ("Cannot connect to the Docker daemon at ..."), Docker 29 ("failed to connect to the docker API at ...", for a unix socket or tcp) and the Windows pipe. */
const ENGINE_DOWN =
  /Cannot connect to the Docker daemon|failed to connect to the docker API|error during connect|daemon running\?/i;

/** why: I7: each docker verb waits as long as its table row says; `image` (the install check) takes a read's bound. */
type DockerVerb = "create" | "image" | "info" | "inspect" | "ps" | "rm" | "start" | "stop";

const DOCKER_TIMEOUT_MS: Readonly<Record<DockerVerb, number>> = {
  create: 30_000,
  image: 30_000,
  info: 10_000,
  inspect: 30_000,
  ps: 30_000,
  rm: 30_000,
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

  async run(args: readonly [DockerVerb, ...string[]]): Promise<ProcessResult> {
    const { baseEnv, context, host, processRunner } = this.#options;
    const result = await processRunner.run(
      "docker",
      context === undefined ? args : ["--context", context, ...args],
      {
        env: host === undefined ? { ...baseEnv } : { ...baseEnv, DOCKER_HOST: host },
        timeoutMs: DOCKER_TIMEOUT_MS[args[0]],
      },
    );
    // why: B36: an engine that stopped between two checks is `engine-unreachable` on any verb, so no caller reads its failed answer as a container that is gone or an empty list.
    if (result.code !== 0 && ENGINE_DOWN.test(result.stderr)) {
      throw new BackendRejectedError(
        "engine-unreachable",
        result.stderr.trim().split("\n")[0] ?? "",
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
    return parseContainerRows(result.stdout);
  }

  /** why: I7: an image is installed when `docker image inspect` finds it, and absent when it exits 1. */
  async hasImage(image: string): Promise<boolean> {
    const result = await this.run(["image", "inspect", image, "--format", "{{.Id}} {{.Size}}"]);
    return result.code === 0;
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
