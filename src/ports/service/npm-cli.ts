import { dirname, join } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";

export type NpmOutcome =
  | { readonly ok: true; readonly output: string }
  | { readonly ok: false; readonly message: string };

export type NpmJsonOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string };

/** why: `output` is the release's exact version. `databases` is `simlock.databases` of its `package.json` as npm printed it, absent when the release has none or a mirror left it out; what it says is the caller's to check. */
export type NpmReleaseOutcome =
  | { readonly ok: true; readonly output: string; readonly databases?: unknown }
  | { readonly ok: false; readonly message: string };

export interface NpmCli {
  view(spec: string, signal?: AbortSignal): Promise<NpmReleaseOutcome>;
  /** why: `stop` asks npm to end, and the answer comes when it has: npm then takes back what it had put there, unless it was done. */
  install(spec: string, stop?: AbortSignal): Promise<NpmOutcome>;
  globalRoot(): Promise<NpmOutcome>;
  versions(signal?: AbortSignal): Promise<NpmJsonOutcome>;
  times(signal?: AbortSignal): Promise<NpmJsonOutcome>;
  field(spec: string, path: string, signal?: AbortSignal): Promise<NpmJsonOutcome>;
}

export interface NpmCall {
  readonly method: "view" | "install" | "globalRoot" | "versions" | "times" | "field";
  readonly spec: string | undefined;
  readonly path?: string;
}

interface FakeScript {
  readonly view: NpmReleaseOutcome[];
  readonly install: NpmOutcome[];
  readonly globalRoot: NpmOutcome[];
  readonly versions: NpmJsonOutcome[];
  readonly times: NpmJsonOutcome[];
  readonly field: NpmJsonOutcome[];
}

export class FakeNpmCli implements NpmCli {
  readonly calls: NpmCall[] = [];
  readonly #script: FakeScript;

  constructor(
    script: {
      readonly [Method in keyof FakeScript]?: readonly FakeScript[Method][number][];
    } = {},
  ) {
    this.#script = {
      view: [...(script.view ?? [])],
      install: [...(script.install ?? [{ ok: true, output: "" }])],
      globalRoot: [...(script.globalRoot ?? [])],
      versions: [...(script.versions ?? [])],
      times: [...(script.times ?? [])],
      field: [...(script.field ?? [])],
    };
  }

  async view(spec: string, _signal?: AbortSignal): Promise<NpmReleaseOutcome> {
    return this.#answer("view", spec);
  }

  async install(spec: string): Promise<NpmOutcome> {
    return this.#answer("install", spec);
  }

  async globalRoot(): Promise<NpmOutcome> {
    return this.#answer("globalRoot", undefined);
  }

  async versions(_signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#answer("versions", undefined);
  }

  async times(_signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#answer("times", undefined);
  }

  async field(spec: string, path: string, _signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#answer("field", spec, path);
  }

  #answer<Method extends keyof FakeScript>(
    method: Method,
    spec: string | undefined,
    path?: string,
  ): FakeScript[Method][number] {
    this.calls.push({ method, spec, ...(path === undefined ? {} : { path }) });
    const queue = this.#script[method] as FakeScript[Method][number][];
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
const DATABASES_FIELD = "simlock.databases";

export class NodeNpmCli implements NpmCli {
  constructor(private readonly options: NodeNpmCliOptions) {}

  async view(spec: string, signal?: AbortSignal): Promise<NpmReleaseOutcome> {
    const args = ["view", spec, "version", DATABASES_FIELD, "--json"];
    const outcome = await this.#json(args, signal);
    return outcome.ok ? releaseOf(outcome.value) : outcome;
  }

  async install(spec: string, stop?: AbortSignal): Promise<NpmOutcome> {
    // why: a flag wins over any npmrc or npm_config variable, so no setting of the user turns the scripts back on.
    const args = ["i", "-g", "--ignore-scripts", spec];
    return this.#run(args, INSTALL_LIMIT_MS, "10 minutes", { stop });
  }

  async globalRoot(): Promise<NpmOutcome> {
    return this.#run(["root", "-g"], SHORT_LIMIT_MS, "30 seconds");
  }

  async versions(signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#json(["view", "simlock", "versions", "--json"], signal);
  }

  async times(signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#json(["view", "simlock", "time", "--json"], signal);
  }

  // why: a deprecation that was lifted is an empty string, which says as little as no answer.
  async field(spec: string, path: string, signal?: AbortSignal): Promise<NpmJsonOutcome> {
    const outcome = await this.#json(["view", spec, path, "--json"], signal);
    if (!outcome.ok) return outcome;
    const value = unwrapped(outcome.value);
    return { ok: true, value: value === "" ? null : value };
  }

  async #json(args: readonly string[], signal?: AbortSignal): Promise<NpmJsonOutcome> {
    const outcome = await this.#run(args, SHORT_LIMIT_MS, "30 seconds", { signal });
    if (!outcome.ok) return outcome;
    if (outcome.output === "") return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(outcome.output) as unknown };
    } catch {
      return { ok: false, message: "npm printed an answer that is not JSON" };
    }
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

// why: npm 12 prints what a view found as a one-element array, npm 10 and 11 print it bare.
function unwrapped(printed: unknown): unknown {
  return Array.isArray(printed) && printed.length === 1 ? (printed[0] as unknown) : printed;
}

// why: npm leaves out a field the release does not have, and prints the only one left bare instead of in an object.
function releaseOf(printed: unknown): NpmReleaseOutcome {
  const value = unwrapped(printed);
  if (typeof value === "string") return { ok: true, output: value };
  const fields = (typeof value === "object" && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  if (typeof fields.version !== "string") return { ok: false, message: "npm named no version" };
  const databases = fields[DATABASES_FIELD];
  return { ok: true, output: fields.version, ...(databases === undefined ? {} : { databases }) };
}

function outcomeOf({ code, stderr, stdout }: ProcessResult, limit: string): NpmOutcome {
  if (code === null) return { ok: false, message: `npm did not finish within ${limit}` };
  if (code !== 0) return { ok: false, message: stderr.trim().slice(-MESSAGE_CHARACTERS) };
  return { ok: true, output: stdout.trim() };
}
