import type {
  ProcessHandle,
  ProcessResult,
  ProcessRunner,
} from "../../../../ports/process/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";

interface Container {
  readonly name: string;
  readonly deviceId: string;
  readonly instance: string;
  readonly port: number;
  state: "created" | "running" | "exited";
}

const ok = (stdout = ""): ProcessResult => ({ code: 0, stderr: "", stdout });
const failed = (stderr: string): ProcessResult => ({ code: 1, stderr, stdout: "" });

function labelOf(args: readonly string[], key: string): string {
  const index = args.findIndex(
    (arg, at) => args[at - 1] === "--label" && arg.startsWith(`${key}=`),
  );
  return index < 0 ? "" : args[index]!.slice(key.length + 1);
}

/**
 * why: Test-only: the Docker engine and the adb server of a Redroid worker, answering by the containers and images they hold, however often and in whatever order they are asked, so the contract suite runs the backend through a whole device life without a script of calls.
 */
export class FakeRedroidEngine implements ProcessRunner {
  readonly containers = new Map<string, Container>();
  /** why: `repository:tag` of every image the engine holds. */
  readonly images: Set<string>;

  constructor(
    images: readonly string[],
    private readonly adb = "/sdk/adb",
  ) {
    this.images = new Set(images);
  }

  async run(command: string, args: readonly string[]): Promise<ProcessResult> {
    return this.spawn(command, args).wait();
  }

  spawn(command: string, args: readonly string[]): ProcessHandle {
    const result = command === "docker" ? this.#docker(args) : this.#adb(command, args);
    return new ScriptedProcessRunner([{ match: { args: [...args], command }, result }]).spawn(
      command,
      args,
    );
  }

  spawnStreaming(command: string, args: readonly string[]): never {
    throw new Error(`the fake engine streams no process: ${command} ${args.join(" ")}`);
  }

  // fallow-ignore-next-line complexity -- a table of the fake engine's docker verbs; each branch is one verb the contract drives.
  #docker(args: readonly string[]): ProcessResult {
    const [verb = "", name = "", extra = ""] = args;
    switch (verb) {
      case "info":
        return ok("linux aarch64\n");
      case "image":
        return this.images.has(extra)
          ? ok("sha256:aa 1000\n")
          : failed(`Error response from daemon: No such image: ${extra}\n`);
      case "create": {
        const container = args[args.indexOf("--name") + 1] ?? "";
        this.containers.set(container, {
          deviceId: labelOf(args, "simlock.device"),
          instance: labelOf(args, "simlock.instance"),
          name: container,
          port: Number(labelOf(args, "simlock.port")),
          state: "created",
        });
        return ok(`${container}\n`);
      }
      case "inspect": {
        const found = this.containers.get(args.at(-1) ?? "");
        return found === undefined
          ? failed(`Error: No such object: ${args.at(-1) ?? ""}\n`)
          : ok(`${found.state} 0 sha256:aa\n`);
      }
      case "start":
      case "stop": {
        const found = this.containers.get(verb === "start" ? name : (args.at(-1) ?? ""));
        if (found === undefined) return failed("Error response from daemon: No such container\n");
        found.state = verb === "start" ? "running" : "exited";
        return ok();
      }
      case "rm":
        this.containers.delete(args.at(-1) ?? "");
        return ok();
      case "ps": {
        const instance = args
          .filter((arg) => arg.startsWith("label=simlock.instance="))
          .map((arg) => arg.slice("label=simlock.instance=".length))[0];
        return ok(
          [...this.containers.values()]
            .filter((container) => instance === undefined || container.instance === instance)
            .map(
              (container) =>
                `${container.name} ${container.state === "created" ? "created" : container.state} ${container.deviceId} ${String(container.port)}\n`,
            )
            .join(""),
        );
      }
      default:
        throw new Error(`the fake engine has no answer for: docker ${args.join(" ")}`);
    }
  }

  #running(serial: string): boolean {
    return [...this.containers.values()].some(
      (container) =>
        `127.0.0.1:${String(container.port)}` === serial && container.state === "running",
    );
  }

  // fallow-ignore-next-line complexity -- a table of the fake engine's adb verbs; each branch is one verb the contract drives.
  #adb(command: string, args: readonly string[]): ProcessResult {
    if (command !== this.adb) {
      throw new Error(`the fake engine has no answer for: ${command} ${args.join(" ")}`);
    }
    if (args[0] === "connect") {
      return this.#running(args[1] ?? "")
        ? ok(`connected to ${args[1] ?? ""}\n`)
        : ok(`failed to connect to ${args[1] ?? ""}\n`);
    }
    if (args[0] === "disconnect") return ok();
    if (args[0] === "devices") {
      return ok(
        `List of devices attached\n${[...this.containers.values()]
          .filter((container) => container.state === "running")
          .map((container) => `127.0.0.1:${String(container.port)}\tdevice\n`)
          .join("")}`,
      );
    }
    if (args[0] === "-s" && args[2] === "shell") {
      if (args.includes("getprop")) return ok(this.#running(args[1] ?? "") ? "1\n" : "\n");
      if (args.includes("pm")) return ok("package:/system/framework/framework-res.apk\n");
    }
    throw new Error(`the fake engine has no answer for: adb ${args.join(" ")}`);
  }
}
