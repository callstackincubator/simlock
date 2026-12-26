import { hostname, release, type } from "node:os";

import type { ProcessRunner } from "../process/index.js";

export interface HostSystem {
  readonly os: string;
  readonly osVersion: string;
  /** why: Node's name for the machine's CPU, which on a Mac is not always the one Node was built for. */
  readonly arch: string;
}

export interface HostInfo {
  /** why: the machine's name, which with the package root names an install (ADR 0125 §10). */
  hostName(): string;
  /** why: Never throws: a fact that cannot be read falls back to what `node:os` reports. */
  read(): Promise<HostSystem>;
}

/** why: Bounds each call, `sw_vers` and `sysctl` (architecture rule 11). They answer in milliseconds. */
const CALL_TIMEOUT_MS = 5_000;

export interface NodeHostInfoOptions {
  readonly processRunner: ProcessRunner;
  /** why: `process.platform`; injected so the macOS path can be tested anywhere. */
  readonly platform: NodeJS.Platform;
  /** why: `process.arch`: the CPU Node was built for. */
  readonly arch: string;
}

/**
 * why: On macOS the kernel version `node:os` reports (`24.5.0`) is not the version anyone looks for,
 * so the product name and version come from `sw_vers`. Everywhere else `node:os` is the answer.
 */
export class NodeHostInfo implements HostInfo {
  constructor(private readonly options: NodeHostInfoOptions) {}

  hostName(): string {
    return hostname();
  }

  async read(): Promise<HostSystem> {
    const { arch, platform } = this.options;
    const kernel = { os: type(), osVersion: release() };
    if (platform !== "darwin") return { arch, ...kernel };
    const [product, macArch] = await Promise.all([this.#macosProduct(), this.#macArch()]);
    return { arch: macArch, ...(product ?? kernel) };
  }

  async #macosProduct(): Promise<Pick<HostSystem, "os" | "osVersion"> | undefined> {
    const output = await this.#output("sw_vers", []);
    if (output === undefined) return undefined;
    const os = swVersField(output, "ProductName");
    const osVersion = swVersField(output, "ProductVersion");
    return os === undefined || osVersion === undefined ? undefined : { os, osVersion };
  }

  /** why: #2916: an x64 Node under Rosetta reports `x64` on an Apple silicon Mac, and the emulator there boots arm64 images only. An Intel Mac prints 0 or has no such key. */
  async #macArch(): Promise<string> {
    const { arch } = this.options;
    if (arch !== "x64") return arch;
    const appleSilicon = await this.#output("sysctl", ["-n", "hw.optional.arm64"]);
    return appleSilicon?.trim() === "1" ? "arm64" : arch;
  }

  async #output(command: string, args: readonly string[]): Promise<string | undefined> {
    try {
      const result = await this.options.processRunner.run(command, args, {
        timeoutMs: CALL_TIMEOUT_MS,
      });
      return result.code === 0 ? result.stdout : undefined;
    } catch {
      return undefined;
    }
  }
}

function swVersField(output: string, key: string): string | undefined {
  const value = output
    .split(/\r?\n/)
    .find((line) => line.startsWith(`${key}:`))
    ?.slice(key.length + 1)
    .trim();
  return value === undefined || value === "" ? undefined : value;
}

export class FakeHostInfo implements HostInfo {
  constructor(
    private readonly system: HostSystem,
    private readonly name = "fake-host",
  ) {}

  hostName(): string {
    return this.name;
  }

  read(): Promise<HostSystem> {
    return Promise.resolve(this.system);
  }
}
