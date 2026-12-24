import type { Clock } from "../ports/clock/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { ProcessRunner } from "../ports/process/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import {
  readCategories,
  readFeatures,
  readVerify,
  readVersion,
  SIMSLIM_VERSION,
  type VerifyAnswer,
} from "./answers.js";
import { type SimslimSettings, type SimslimWarning, SlimLists, type SlimPlan } from "./lists.js";
import { failureText, type ProgramOutcome, SimslimProgram } from "./program.js";
import { setUnmanagedServices } from "./settings-file.js";

const START_TIMEOUT_MS = 10_000;
const START_TRIES = 2;
const WRITE_TIMEOUT_MS = 60_000;
// why: simslim's own limit for a simulator just after its first boot.
const CHECK_TIMEOUT_MS = 120_000;

export interface SimslimOptions {
  readonly clock: Clock;
  /** why: the folder every `SlimRequest` will name, checked once at the start; `undefined` for Xcode's own set. */
  readonly deviceSet: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly filesystem: Filesystem;
  readonly logger: Logger;
  readonly processRunner: ProcessRunner;
  /** why: the program the package ships for this Mac's processor; no setting names another (ADR 0133 §3). */
  readonly program: string;
  /** why: the worker's `ios.slim`. */
  readonly settings: SimslimSettings;
}

export interface SlimRequest {
  readonly udid: string;
  /** why: the folder simslim is given with `--set`; `undefined` for Xcode's own set, which it reads unasked. */
  readonly deviceSet: string | undefined;
  /** why: the simulator's `disabled.plist`, whose place the driver knows, since it also removes the folder. */
  readonly settingsFile: string;
  readonly except: readonly string[];
  readonly needs: readonly string[];
}

/** why: the outcome table of #2703, one kind per outcome: `slimmed` is a proven slim, which is announced; `slim` one that was written or checked, but not both; `refused` a boot that fails, because a service the lease asked for is off or was not checked. */
export type SlimVerdict =
  | { readonly kind: "slimmed"; readonly durationMs: number }
  | { readonly kind: "slim"; readonly detail: string }
  | { readonly kind: "full"; readonly detail?: string }
  | { readonly kind: "refused"; readonly detail: string };

export interface WrittenSlim {
  readonly version: string;
  /** why: the categories turned off on this simulator. */
  readonly categories: readonly string[];
  /** why: once, on the simulator booted after the write. */
  check(): Promise<SlimVerdict>;
}

/** why: ADR 0133 §1: the one owner of simslim, started once per daemon; what it says about itself never changes after `ready`. */
export interface Simslim {
  /** why: settles once simslim answered or was given up, at most 20 s after the start, and never rejects. */
  readonly ready: Promise<void>;
  /** why: why slim cannot be served, as the end of "simslim could not run (...)"; `undefined` once it can. */
  readonly unavailable: string | undefined;
  readonly warnings: readonly SimslimWarning[];
  readonly categories: readonly string[];
  /** why: the categories this worker turns off, in simslim's order. */
  readonly slimCategories: readonly string[];
  turnsOff(needs: readonly string[]): boolean;
  /** why: for a simulator that is shut down. A write that fails is told by `check`, since the simulator may come up as asked all the same. */
  write(request: SlimRequest): Promise<WrittenSlim>;
  /** why: ends the calls under way and refuses later ones, so only for a simslim nothing will slim with any more. */
  stop(): void;
}

export function startSimslim(options: SimslimOptions): Simslim {
  return new RunningSimslim(options);
}

class RunningSimslim implements Simslim {
  readonly ready: Promise<void>;
  #lists: SlimLists | undefined;
  readonly #options: SimslimOptions;
  readonly #program: SimslimProgram;
  #unavailable: string | undefined = "it has not answered yet";
  #warnings: readonly SimslimWarning[] = [];

  constructor(options: SimslimOptions) {
    this.#options = options;
    this.#program = new SimslimProgram({
      clock: options.clock,
      environment: options.environment,
      path: options.program,
      processRunner: options.processRunner,
    });
    this.ready = this.#start();
  }

  get unavailable(): string | undefined {
    return this.#unavailable;
  }

  get warnings(): readonly SimslimWarning[] {
    return this.#warnings;
  }

  get categories(): readonly string[] {
    return this.#lists?.categories.map((category) => category.name) ?? [];
  }

  get slimCategories(): readonly string[] {
    return this.#lists?.slimCategories([]) ?? [];
  }

  turnsOff(needs: readonly string[]): boolean {
    return this.#lists?.turnsOff(needs) ?? false;
  }

  async write(request: SlimRequest): Promise<WrittenSlim> {
    const lists = this.#lists;
    if (lists === undefined) {
      throw new Error(`simslim could not run (${this.#unavailable ?? "it has no lists"})`);
    }
    const startedAt = this.#options.clock.now();
    const { except, needs } = request;
    const plan = lists.planFor(except, needs);
    const failures = [
      await this.#setUnmanaged(request.settingsFile, plan.exclude, lists.managed),
      await this.#on(request, plan.args),
    ].filter((failure) => failure !== undefined);
    const failed = failures.length === 0 ? undefined : failures.join("; ");
    return {
      categories: lists.slimCategories(except),
      check: async () => {
        const answer = await this.#verify(request, plan.args);
        return judge(answer, { ...plan, failed }, () => this.#options.clock.now() - startedAt);
      },
      version: SIMSLIM_VERSION,
    };
  }

  stop(): void {
    this.#program.stop();
  }

  async #start(): Promise<void> {
    const { deviceSet, filesystem, logger, program, settings } = this.#options;
    try {
      if (deviceSet !== undefined && !canBeNamed(deviceSet)) {
        throw new Unavailable(
          `it cannot take the device root ${JSON.stringify(deviceSet)}, which has a comma or ends in a space`,
          "Set drivers.ios.deviceRoot to a path without one, then restart the daemon.",
        );
      }
      if (!(await filesystem.exists(program))) throw new Unavailable(`${program} is missing`);
      const [version, categories, features] = await Promise.all([
        this.#ask("version", ["version"], readVersion),
        this.#ask("profiles --json", ["profiles", "--json"], readCategories),
        this.#ask("doctor --list --json", ["doctor", "--list", "--json"], readFeatures),
      ]);
      if (version !== SIMSLIM_VERSION) {
        throw new Unavailable(
          `it is version ${version.slice(0, 40)}, and this Simlock works with ${SIMSLIM_VERSION}`,
        );
      }
      this.#lists = new SlimLists(categories, features, settings);
      this.#unavailable = undefined;
      this.#warnings = this.#lists.warnings();
    } catch (error: unknown) {
      this.#unavailable = error instanceof Unavailable ? error.message : errorMessage(error);
      this.#warnings = [
        {
          code: "simslim-unavailable",
          message:
            `iOS leases cannot be slim: simslim could not run (${this.#unavailable}). ` +
            (error instanceof Unavailable ? error.fix : REINSTALL),
        },
      ];
    }
    for (const { code, message } of this.#warnings) logger.warn(message, { code });
  }

  async #ask<Answer>(
    name: string,
    args: readonly string[],
    read: (stdout: string) => Answer | undefined,
  ): Promise<Answer> {
    let why = "";
    for (let tried = 0; tried < START_TRIES; tried += 1) {
      const outcome = await this.#program.call(name, args, START_TIMEOUT_MS);
      if (outcome.kind !== "finished") {
        why = `it ${outcome.why}`;
        continue;
      }
      const answer = outcome.result.code === 0 ? read(outcome.result.stdout) : undefined;
      if (answer !== undefined) return answer;
      why = `its answer to \`${name}\` cannot be used: ${
        outcome.result.code === 0 ? "it has another shape" : failureText(outcome.result)
      }`;
    }
    throw new Unavailable(why);
  }

  async #setUnmanaged(
    file: string,
    exclude: readonly string[],
    managed: ReadonlySet<string>,
  ): Promise<string | undefined> {
    try {
      await setUnmanagedServices(this.#options.filesystem, file, exclude, managed);
      return undefined;
    } catch (error: unknown) {
      return `could not write the services of ios.slim.exclude: ${errorMessage(error)}`;
    }
  }

  async #on(request: SlimRequest, lists: readonly string[]): Promise<string | undefined> {
    const outcome = await this.#program.call(
      "on",
      [...setOf(request), "on", request.udid, "--no-boot", ...lists],
      WRITE_TIMEOUT_MS,
    );
    const why = failureOf(outcome);
    return why === undefined ? undefined : `simslim could not write its settings: ${why}`;
  }

  async #verify(
    request: SlimRequest,
    lists: readonly string[],
  ): Promise<VerifyAnswer | { readonly kind: "none"; readonly why: string }> {
    const outcome = await this.#program.call(
      "verify",
      [...setOf(request), "verify", request.udid, "--json", ...lists],
      CHECK_TIMEOUT_MS,
    );
    if (outcome.kind !== "finished") return { kind: "none", why: `it ${outcome.why}` };
    const { code, stdout } = outcome.result;
    return (
      readVerify(code, stdout) ?? {
        kind: "none",
        why: code === 0 ? "its answer has another shape" : failureText(outcome.result),
      }
    );
  }
}

const REINSTALL = "Allow or reinstall it, then restart the daemon.";

class Unavailable extends Error {
  constructor(
    message: string,
    readonly fix = REINSTALL,
  ) {
    super(message);
  }
}

/** why: simslim splits `--set` at commas and trims each part, so it would look for the simulators in another folder and find none. */
function canBeNamed(deviceSet: string): boolean {
  return !deviceSet.includes(",") && deviceSet.trim() === deviceSet;
}

/** why: `--set` is simslim's global flag, so it stands before the command. */
function setOf({ deviceSet }: SlimRequest): readonly string[] {
  return deviceSet === undefined ? [] : ["--set", deviceSet];
}

function failureOf(outcome: ProgramOutcome): string | undefined {
  if (outcome.kind !== "finished") return `it ${outcome.why}`;
  return outcome.result.code === 0 ? undefined : failureText(outcome.result);
}

type Differs = Extract<VerifyAnswer, { readonly kind: "differs" }>;

interface JudgedPlan extends SlimPlan {
  /** why: what went wrong before the boot; `undefined` when `on` worked. */
  readonly failed: string | undefined;
}

/** why: the outcome table of #2703, a row per answer of `verify`, since an `on` that exited 0 proves nothing; a failed `on` takes the proof away, and with no answer either, nothing confirms the simulator is slim. */
function judge(
  answer: VerifyAnswer | { readonly kind: "none"; readonly why: string },
  plan: JudgedPlan,
  duration: () => number,
): SlimVerdict {
  switch (answer.kind) {
    case "matches":
      return plan.failed === undefined ? proven(plan, duration) : unproven(plan, plan.failed);
    case "differs":
      return different(plan, answer);
    case "none":
      return unproven(
        plan,
        joined(plan.failed, `simslim could not check it: ${answer.why}`),
        plan.failed === undefined ? "slim" : "full",
      );
  }
}

function proven(plan: JudgedPlan, duration: () => number): SlimVerdict {
  if (!plan.turnsNothingOff) return { durationMs: duration(), kind: "slimmed" };
  const { nothingOffDetail: detail } = plan;
  return detail === undefined ? { kind: "full" } : { detail, kind: "full" };
}

function unproven(plan: JudgedPlan, detail: string, kind: "slim" | "full" = "slim"): SlimVerdict {
  if (plan.strict) return { detail, kind: "refused" };
  return plan.turnsNothingOff
    ? { detail: joined(plan.nothingOffDetail, detail), kind: "full" }
    : { detail, kind };
}

/** why: a lease is refused only for a service it asked to keep; any other difference leaves it a simulator that is not slim. */
function different(plan: JudgedPlan, answer: Differs): SlimVerdict {
  const detail = joined(plan.failed, differenceText(answer));
  const missed = answer.wronglyOff.find((label) => plan.askedFor.has(label));
  return plan.strict && missed !== undefined
    ? { detail: joined(detail, `off although asked for: ${missed}`), kind: "refused" }
    : { detail, kind: "full" };
}

function joined(first: string | undefined, second: string): string {
  return first === undefined ? second : `${first}; ${second}`;
}

function differenceText({ stillOn, wronglyOff }: Differs): string {
  const count = stillOn.length + wronglyOff.length;
  return `${String(count)} services did not come up as simslim set them; first: ${stillOn[0] ?? wronglyOff[0] ?? ""}`;
}
