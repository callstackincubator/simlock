import { dirname, join } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";

export type NpmOutcome =
  | { readonly ok: true; readonly output: string }
  | { readonly ok: false; readonly message: string };

export interface NpmCli {
  view(spec: string, signal?: AbortSignal): Promise<NpmOutcome>;
  /** why: `stop` asks npm to end, and the answer comes when it has: npm then takes back what it had put there, unless it was done. */
  install(spec: string, stop?: AbortSignal): Promise<NpmOutcome>;
  globalRoot(): Promise<NpmOutcome>;
}

export interface NpmCall {
  readonly method: "view" | "install" | "globalRoot";
  readonly spec: string | undefined;
}

export class FakeNpmCli implements NpmCli {
  readonly calls: NpmCall[] = [];
  readonly #script: Record<NpmCall["method"], NpmOutcome[]>;

  constructor(script: Partial<Record<NpmCall["method"], readonly NpmOutcome[]>> = {}) {
    this.#script = {
      view: [...(script.view ?? [])],
      install: [...(script.install ?? [{ ok: true, output: "" }])],
      globalRoot: [...(script.globalRoot ?? [])],
    };
  }

  async view(spec: string, _signal?: AbortSignal): Promise<NpmOutcome> {
    return this.#answer("view", spec);
  }

  async install(spec: string): Promise<NpmOutcome> {
    return this.#answer("install", spec);
  }

  async globalRoot(): Promise<NpmOutcome> {
    return this.#answer("globalRoot", undefined);
  }

  #answer(method: NpmCall["method"], spec: string | undefined): NpmOutcome {
    this.calls.push({ method, spec });
    const queue = this.#script[method];
    const outcome = queue.length > 1 ? queue.shift() : queue[0];
    if (outcome === undefined) {
      throw new Error(`FakeNpmCli has no answer for ${method}`);
    }
    return outcome;
  }
}

export interface NodeNpmCliOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly dataDirectory: string;
  readonly execPath?: string;
  /** why: absent, npm gets this process's own. */
  readonly env?: NodeJS.ProcessEnv;
}

const SHORT_LIMIT_MS = 30_000;
const INSTALL_LIMIT_MS = 10 * 60_000;
const MESSAGE_CHARACTERS = 2000;

export class NodeNpmCli implements NpmCli {
  constructor(private readonly options: NodeNpmCliOptions) {}

  async view(spec: string, signal?: AbortSignal): Promise<NpmOutcome> {
    return this.#run(["view", spec, "version"], SHORT_LIMIT_MS, "30 seconds", { signal });
  }

  async install(spec: string, stop?: AbortSignal): Promise<NpmOutcome> {
    return this.#run(["i", "-g", spec], INSTALL_LIMIT_MS, "10 minutes", { stop });
  }

  async globalRoot(): Promise<NpmOutcome> {
    return this.#run(["root", "-g"], SHORT_LIMIT_MS, "30 seconds");
  }

  // why: the Windows installer has no `npm` symlink, only a shell wrapper Node cannot parse.
  async #script(node: string): Promise<string> {
    const bundled = join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
    if (await this.options.filesystem.exists(bundled)) return bundled;
    return this.options.filesystem.realpath(join(dirname(node), "npm"));
  }

  async #run(
    args: readonly string[],
    timeoutMs: number,
    limit: string,
    {
      signal,
      stop,
    }: { readonly signal?: AbortSignal | undefined; readonly stop?: AbortSignal | undefined } = {},
  ): Promise<NpmOutcome> {
    const node = this.options.execPath ?? process.execPath;
    const script = await this.#script(node);
    const result = await this.options.runner.run(node, [script, ...args], {
      cwd: this.options.dataDirectory,
      timeoutMs,
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
      ...(signal === undefined ? {} : { signal }),
      ...(stop === undefined ? {} : { stop }),
    });
    if (stop?.aborted === true && result.code !== 0) return { ok: false, message: "npm was ended" };
    return outcomeOf(result, limit);
  }
}

function outcomeOf({ code, stderr, stdout }: ProcessResult, limit: string): NpmOutcome {
  if (code === null) return { ok: false, message: `npm did not finish within ${limit}` };
  if (code !== 0) return { ok: false, message: stderr.trim().slice(-MESSAGE_CHARACTERS) };
  return { ok: true, output: stdout.trim() };
}
