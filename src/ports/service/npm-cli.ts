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

export interface NpmInstallOptions {
  /** why: asks npm to end, and the answer comes when it has: npm then takes back what it had put there, unless it was done. */
  readonly stop?: AbortSignal;
  /** why: ADR 0147 §2: the folder a `download` of the same spec filled. npm then installs from it alone and asks no registry. */
  readonly downloaded?: string;
}

export interface NpmCli {
  view(spec: string, signal?: AbortSignal): Promise<NpmReleaseOutcome>;
  /** why: fetches the package and all it needs into `folder`, with an npm cache of its own there, and leaves the global install and the user's cache alone. */
  download(spec: string, folder: string): Promise<NpmOutcome>;
  /** why: ADR 0147 §2: the hash, as `sha512-<base64>`, that npm will hold `spec` to when it installs it from `folder`. `folder` is one a `download` of the same spec filled. */
  downloadedHash(spec: string, folder: string): Promise<NpmOutcome>;
  install(spec: string, options?: NpmInstallOptions): Promise<NpmOutcome>;
  globalRoot(): Promise<NpmOutcome>;
  versions(signal?: AbortSignal): Promise<NpmJsonOutcome>;
  times(signal?: AbortSignal): Promise<NpmJsonOutcome>;
  field(spec: string, path: string, signal?: AbortSignal): Promise<NpmJsonOutcome>;
}

export interface NpmCall {
  readonly method: keyof FakeScript;
  readonly spec: string | undefined;
  /** why: the field asked for, or the folder downloaded to or installed from. */
  readonly path?: string;
}

interface FakeScript {
  readonly view: NpmReleaseOutcome[];
  readonly download: NpmOutcome[];
  readonly downloadedHash: NpmOutcome[];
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
      download: [...(script.download ?? [{ ok: true, output: "" }])],
      downloadedHash: [...(script.downloadedHash ?? [])],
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

  async download(spec: string, folder: string): Promise<NpmOutcome> {
    return this.#answer("download", spec, folder);
  }

  async downloadedHash(spec: string, folder: string): Promise<NpmOutcome> {
    return this.#answer("downloadedHash", spec, folder);
  }

  async install(spec: string, options: NpmInstallOptions = {}): Promise<NpmOutcome> {
    return this.#answer("install", spec, options.downloaded);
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
const SHORT = "30 seconds";
const INSTALL_LIMIT_MS = 10 * 60_000;
// why: an install from a download only unpacks files. With the download's 10 minutes, a stop and a start it still ends within the 30 minutes a gateway gives an updated worker to come back.
const OFFLINE_INSTALL_LIMIT_MS = 4 * 60_000;
const MESSAGE_CHARACTERS = 2000;
const DATABASES_FIELD = "simlock.databases";
// why: a flag wins over any npmrc or npm_config variable, so no setting of the user turns the scripts back on.
const INSTALL = ["i", "-g", "--ignore-scripts"];

const LOCK_ONLY = [
  "i",
  "--global=false",
  // why: `location=global` in the user's npmrc wins over the flag above.
  "--location=project",
  "--ignore-scripts",
  "--package-lock-only",
  "--package-lock=true",
  "--save=true",
  "--dry-run=false",
  "--lockfile-version=3",
];

// why: npm names a log in the cache it was given, and that cache is removed with the download.
const LOG_LINE = /^npm \S+ A complete log of this run can be found in:.*$/gm;

/** why: the npm of the Node that runs. The Windows installer has no `npm` symlink, only a shell wrapper Node cannot parse. */
export async function npmScript(filesystem: Filesystem, node: string): Promise<string> {
  const bundled = join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
  if (await filesystem.exists(bundled)) return bundled;
  return filesystem.realpath(join(dirname(node), "npm"));
}

/** why: every call is a global one (`-g`): npm then reads the user's and the global npmrc and no project's, so an `.npmrc` in the data folder, or in a project around it, says nothing (ADR 0147 §5). Tried on npm 10, 11 and 12. */
export class NodeNpmCli implements NpmCli {
  constructor(private readonly options: NodeNpmCliOptions) {}

  async view(spec: string, signal?: AbortSignal): Promise<NpmReleaseOutcome> {
    const args = ["view", "-g", spec, "version", DATABASES_FIELD, "--json"];
    const outcome = await this.#json(args, signal);
    return outcome.ok ? releaseOf(outcome.value) : outcome;
  }

  async download(spec: string, folder: string): Promise<NpmOutcome> {
    const found = await this.#globalConfig();
    if (!found.ok) return found;
    const prefix = join(folder, "prefix");
    const flags = ["--prefix", prefix, "--globalconfig", found.output];
    const args = [...INSTALL, ...flags, ...cacheIn(folder), spec];
    const outcome = await this.#run(args, INSTALL_LIMIT_MS, "10 minutes");
    // why: only the cache is installed from. npm leaves a broken global install behind when the disk fills, so this copy, as large as the install itself, must not take the room that one needs.
    await this.options.filesystem.rm(prefix);
    return withoutLog(outcome);
  }

  // why: only npm knows which of the answers in its cache it will install from, so npm is asked: a lockfile made offline from that cache names the hash it then checks the package against as it unpacks it. `npm view` and `npm pack` read another document of the registry. The user's npmrc must not change what is written, so each setting that could is a flag.
  async downloadedHash(spec: string, folder: string): Promise<NpmOutcome> {
    const { filesystem } = this.options;
    const found = await this.#globalConfig();
    if (!found.ok) return found;
    const lock = join(folder, "lock");
    await filesystem.rm(lock);
    await filesystem.mkdir(lock);
    const flags = ["--prefix", lock, "--globalconfig", found.output];
    const args = [...LOCK_ONLY, "--offline", ...cacheIn(folder), ...flags, spec];
    const outcome = withoutLog(await this.#run(args, SHORT_LIMIT_MS, SHORT));
    if (!outcome.ok) return outcome;
    return lockedHash(await filesystem.readFile(join(lock, "package-lock.json")));
  }

  async install(spec: string, options: NpmInstallOptions = {}): Promise<NpmOutcome> {
    const { downloaded, stop } = options;
    if (downloaded === undefined) {
      return this.#run([...INSTALL, spec], INSTALL_LIMIT_MS, "10 minutes", { stop });
    }
    const args = [...INSTALL, "--offline", ...cacheIn(downloaded), spec];
    return withoutLog(await this.#run(args, OFFLINE_INSTALL_LIMIT_MS, "4 minutes", { stop }));
  }

  // why: npm looks for the global npmrc under the prefix it is given, and a registry set there must count for a call with a prefix of its own too.
  #globalConfig(): Promise<NpmOutcome> {
    return this.#run(["config", "get", "-g", "globalconfig"], SHORT_LIMIT_MS, SHORT);
  }

  async globalRoot(): Promise<NpmOutcome> {
    return this.#run(["root", "-g"], SHORT_LIMIT_MS, SHORT);
  }

  async versions(signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#json(["view", "-g", "simlock", "versions", "--json"], signal);
  }

  async times(signal?: AbortSignal): Promise<NpmJsonOutcome> {
    return this.#json(["view", "-g", "simlock", "time", "--json"], signal);
  }

  // why: a deprecation that was lifted is an empty string, which says as little as no answer.
  async field(spec: string, path: string, signal?: AbortSignal): Promise<NpmJsonOutcome> {
    const outcome = await this.#json(["view", "-g", spec, path, "--json"], signal);
    if (!outcome.ok) return outcome;
    const value = unwrapped(outcome.value);
    return { ok: true, value: value === "" ? null : value };
  }

  async #json(args: readonly string[], signal?: AbortSignal): Promise<NpmJsonOutcome> {
    const outcome = await this.#run(args, SHORT_LIMIT_MS, SHORT, { signal });
    if (!outcome.ok) return outcome;
    if (outcome.output === "") return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(outcome.output) as unknown };
    } catch {
      return { ok: false, message: "npm printed an answer that is not JSON" };
    }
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
    const script = await npmScript(this.options.filesystem, node);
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

function cacheIn(folder: string): readonly string[] {
  return ["--cache", join(folder, "cache")];
}

function withoutLog(outcome: NpmOutcome): NpmOutcome {
  return outcome.ok
    ? outcome
    : { ok: false, message: outcome.message.replace(LOG_LINE, "").trim() };
}

// why: npm writes the package's place relative to a folder it may know by another path. A second simlock among the packages would leave open which one is installed.
function lockedHash(contents: string): NpmOutcome {
  const { packages } = JSON.parse(contents) as {
    readonly packages: Readonly<Record<string, { readonly integrity?: unknown }>>;
  };
  const found = Object.entries(packages).filter(([place]) =>
    /(^|\/)node_modules\/simlock$/.test(place),
  );
  const hash = found.length === 1 ? found[0]?.[1].integrity : undefined;
  return typeof hash === "string"
    ? { ok: true, output: hash }
    : { ok: false, message: "npm gives no hash for the downloaded package" };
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

// why: on a full disk npm prints a warning for each file it could not write, which would push its reason out of the text.
function reasonIn(stderr: string): string {
  const errors = stderr.split(/\r?\n/).filter((line) => /^npm (error|ERR!)/.test(line));
  return errors.length === 0 ? stderr.trim() : errors.join("\n").trim();
}

function outcomeOf({ code, stderr, stdout }: ProcessResult, limit: string): NpmOutcome {
  if (code === null) return { ok: false, message: `npm did not finish within ${limit}` };
  if (code !== 0) return { ok: false, message: reasonIn(stderr).slice(-MESSAGE_CHARACTERS) };
  return { ok: true, output: stdout.trim() };
}
