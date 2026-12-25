import { delimiter, dirname, join } from "node:path";

import type { Clock } from "../clock/index.js";
import type { Filesystem } from "../filesystem/index.js";
import type { ProcessResult, ProcessRunner } from "../process/index.js";
import { npmScript } from "./npm-cli.js";
import { DATA_DIRECTORY_MODE } from "./paths.js";

const SERVERS = { npm: "registry.npmjs.org", sigstore: "tuf-repo-cdn.sigstore.dev" } as const;
export type CheckServer = keyof typeof SERVERS;

const REASONS = {
  missing: "npm has no statement of who built it",
  unreadable: "its statement of who built it cannot be read",
  signer: "its statement was not signed by Simlock's own release workflow",
  "other-package": "its statement is about another package",
} as const;

/** why: what the check's process prints, one JSON line under `simlockReleaseCheck`. */
export type CheckAnswer =
  | { readonly result: "verified"; readonly version: string; readonly sha512: string }
  | { readonly result: "not-verified"; readonly reason: keyof typeof REASONS }
  | { readonly result: "unavailable"; readonly server: CheckServer; readonly problem: string };

/** why: ADR 0147 §4: `not-verified` is a statement that is wrong or missing, `unavailable` one that could not be had. `sha512` is the package's hash in hex, as our workflow signed it. */
export type ReleaseCheckOutcome =
  | { readonly outcome: "verified"; readonly sha512: string }
  | { readonly outcome: "not-verified" | "unavailable"; readonly message: string };

export interface ReleaseCheck {
  /** why: answers within 20 seconds and never rejects; `stop` ends it at once, as `unavailable`. */
  check(version: string, stop: AbortSignal): Promise<ReleaseCheckOutcome>;
}

export class FakeReleaseCheck implements ReleaseCheck {
  readonly checked: string[] = [];
  readonly #answers: ReleaseCheckOutcome[];

  constructor(
    answers: readonly ReleaseCheckOutcome[] = [{ outcome: "verified", sha512: "ab".repeat(64) }],
  ) {
    this.#answers = [...answers];
  }

  async check(version: string, _stop: AbortSignal): Promise<ReleaseCheckOutcome> {
    this.checked.push(version);
    const answer = this.#answers.length > 1 ? this.#answers.shift() : this.#answers[0];
    if (answer === undefined) throw new Error("FakeReleaseCheck has no answer");
    return answer;
  }
}

interface NodeReleaseCheckOptions {
  readonly runner: ProcessRunner;
  readonly filesystem: Filesystem;
  readonly clock: Clock;
  readonly packageRoot: string;
  readonly dataDirectory: string;
  readonly execPath?: string;
  /** why: absent, npm gets this process's own. */
  readonly env?: NodeJS.ProcessEnv;
}

// why: a gateway waits 90 seconds for a worker's answer, and two npm calls of up to 30 come before this.
const LIMIT_MS = 20_000;
// why: the rest is for the processes to end in.
const RUN_LIMIT_MS = 18_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const KEYS_FOLDER = "update-check";
const SHA512 = /^[0-9a-f]{128}$/;
const PROBLEM = /^[\w ()]{1,100}$/;
const FAILED = "the check did not end as it should";
const LATE = "the check did not end within 20 seconds";

/**
 * why: ADR 0147 §1 and §5. The check is a process of its own, so its library never loads in a daemon, and `npm run` starts it, which hands npm's proxy and certificate settings over in the environment.
 * As a global call (`-g`) in Simlock's own package folder, npm reads that folder's `package.json` and no project's npmrc. Tried on npm 10, 11 and 12.
 */
export class NodeReleaseCheck implements ReleaseCheck {
  #cleared: Promise<void> | undefined;
  #checks = 0;

  constructor(private readonly options: NodeReleaseCheckOptions) {}

  async check(version: string, stop: AbortSignal): Promise<ReleaseCheckOutcome> {
    const { clock } = this.options;
    let end: (outcome: ReleaseCheckOutcome) => void = () => undefined;
    const ended = new Promise<ReleaseCheckOutcome>((resolve) => {
      end = resolve;
    });
    const stopped = (): void => end(unavailable(FAILED));
    const timer = clock.setTimer(LIMIT_MS, () => end(unavailable(LATE)));
    stop.addEventListener("abort", stopped, { once: true });
    if (stop.aborted) stopped();
    try {
      const run = this.#run(version, stop).catch(() => unavailable(FAILED));
      return await Promise.race([run, ended]);
    } finally {
      clock.cancel(timer);
      stop.removeEventListener("abort", stopped);
    }
  }

  async #run(version: string, stop: AbortSignal): Promise<ReleaseCheckOutcome> {
    const { filesystem, packageRoot, runner } = this.options;
    const node = this.options.execPath ?? process.execPath;
    const script = await npmScript(filesystem, node);
    const keys = await this.#keysFolder();
    try {
      const result = await runner.run(node, [script, "run", "-g", "--silent", "release-check"], {
        cwd: packageRoot,
        env: {
          ...withNodeFirst(this.options.env ?? process.env, node),
          // why: in the environment and not among the arguments, which npm would hand to a shell.
          SIMLOCK_RELEASE_CHECK: version,
          SIMLOCK_RELEASE_CHECK_KEYS: keys,
        },
        killTree: true,
        maxStdoutBytes: OUTPUT_LIMIT_BYTES,
        stop,
        timeoutMs: RUN_LIMIT_MS,
      });
      return outcomeOf(result, version);
    } finally {
      await filesystem.rm(keys).catch(() => undefined);
    }
  }

  // why: a folder for each check, as an automatic one and one a user asked for may run at once. What a daemon killed halfway left would trip the library over for good, so the first check clears it.
  async #keysFolder(): Promise<string> {
    const { dataDirectory, filesystem } = this.options;
    const root = join(dataDirectory, KEYS_FOLDER);
    this.#checks += 1;
    const keys = join(root, String(this.#checks));
    this.#cleared ??= filesystem.rm(root);
    try {
      await this.#cleared;
    } catch (error: unknown) {
      this.#cleared = undefined;
      throw error;
    }
    await filesystem.mkdirp(keys, { mode: DATA_DIRECTORY_MODE });
    return keys;
  }
}

// why: the script names `node`, which reads the same in every shell npm may use, and a daemon that a service started may have none on its path, or another.
function withNodeFirst(env: NodeJS.ProcessEnv, node: string): NodeJS.ProcessEnv {
  const name = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const path = env[name];
  return { ...env, [name]: [dirname(node), ...(path ? [path] : [])].join(delimiter) };
}

function unavailable(message: string): ReleaseCheckOutcome {
  return { outcome: "unavailable", message };
}

type Printed = Readonly<Record<string, unknown>>;

function printedBy(stdout: string): Printed | undefined {
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith('{"simlockReleaseCheck":'));
  if (lines.length !== 1) return undefined;
  try {
    const { simlockReleaseCheck } = JSON.parse(lines[0] ?? "") as Printed;
    return typeof simlockReleaseCheck === "object" && simlockReleaseCheck !== null
      ? (simlockReleaseCheck as Printed)
      : undefined;
  } catch {
    return undefined;
  }
}

// why: what the process printed is read as untrusted: only a whole answer about this version counts, and only words from here reach a user.
function outcomeOf(result: ProcessResult, version: string): ReleaseCheckOutcome {
  if (result.endedBy === "timeout") return unavailable(LATE);
  const printed = result.code === 0 ? printedBy(result.stdout) : undefined;
  if (printed === undefined) return unavailable(FAILED);
  if (printed.result === "verified") return verified(printed, version);
  return printed.result === "not-verified" ? refused(printed) : notHad(printed);
}

function verified(printed: Printed, version: string): ReleaseCheckOutcome {
  const { sha512 } = printed;
  return printed.version === version && typeof sha512 === "string" && SHA512.test(sha512)
    ? { outcome: "verified", sha512 }
    : unavailable(FAILED);
}

function refused({ reason }: Printed): ReleaseCheckOutcome {
  const message = Object.entries(REASONS).find(([name]) => name === reason)?.[1];
  return message === undefined ? unavailable(FAILED) : { outcome: "not-verified", message };
}

function notHad({ problem, server }: Printed): ReleaseCheckOutcome {
  const host = Object.entries(SERVERS).find(([name]) => name === server)?.[1];
  return host !== undefined && typeof problem === "string" && PROBLEM.test(problem)
    ? unavailable(`${host} ${problem}`)
    : unavailable(FAILED);
}
