import type { Clock } from "../../../../ports/clock/index.js";
import { BootTimeoutError } from "../../../../driver-api/index.js";
import type { Graphics } from "./avd-config.js";
import { EmulatorExitedError } from "./emulator-failures.js";
import type { AndroidHostGpuTable, HostGpuRow } from "./source-data.js";

/** why: ADR 0120 §4: the value of `android.emulator.gpu` that is Simlock's own and is never passed to the emulator. */
const HOST_IF_USABLE = "host-if-usable";

const VERSION_KEY_MAX_LENGTH = 100;
const DETAIL_MAX_LENGTH = 300;
const SOFTWARE_ADAPTERS = [
  "swiftshader",
  "llvmpipe",
  "lavapipe",
  "softpipe",
  "microsoft basic render",
  "software renderer",
];
const TRANSLATOR_PREFIX = "Android Emulator OpenGL ES Translator (";

/** why: ADR 0120 §5: the emulator names its graphics adapter within about a second of its start (0.7 to 2.9 s measured, 37.2.13 on an M1 Pro); 30 s is a first value, decided for the maintainer, that waits out a slow or busy host and still ends a trial whose log never names one (its wording changed) well before the boot timeout. */
const ADAPTER_WATCH_LIMIT_MS = 30_000;

/** why: I3: what a make says after the boot of a seed under the host GPU exits or runs out of time, since the emulator's own error rarely names the GPU. */
const HOST_GPU_HINT = "If the host GPU is the cause, set android.emulator.gpu to auto.";

/** why: ADR 0120 §5: the watch never outlasts the boot's own time limit. */
export function adapterWatchLimit(bootTimeoutMs: number): number {
  return Math.min(ADAPTER_WATCH_LIMIT_MS, bootTimeoutMs);
}

/** why: ADR 0120 §5: the answer of a host GPU check, as `doctor` and the daemon log name it. */
export interface HostGpuCheckedDiagnostic {
  readonly kind: "host-gpu-checked";
  readonly usable: boolean;
  readonly detail: string;
  readonly emulatorVersion: string;
  /** why: up to 10 lines of the emulator's log, only after a boot that exited or hung. */
  readonly output?: readonly string[];
}

export type HostGpuVerdict =
  | { readonly usable: true; readonly detail: string }
  | { readonly usable: false; readonly reason: string };

/** why: what the trial boot tells its make while the emulator runs: the host GPU named by its log is usable, so the answer is recorded at once and the boot goes on. */
export interface AdapterTrial {
  readonly onUsable: (adapter: string) => void;
}

/** why: S2 keys an answer by the first line of `emulator -version` up to its build id, so a rebuild of one version keeps its answer. */
function hostGpuVersionKey(version: string): string {
  const firstLine = version.split(/\r?\n/)[0] ?? "";
  const buildId = firstLine.indexOf(" (build_id");
  return (buildId < 0 ? firstLine : firstLine.slice(0, buildId)).slice(0, VERSION_KEY_MAX_LENGTH);
}

/** why: I3: the first `Graphics Adapter <name>` line of the emulator's log, without its translator wrapper; `undefined` while there is none. The vendor line before it is skipped, and a line without its newline is still being written, unless `whole` is false because nothing writes any more. */
export function adapterOf(log: string, whole: boolean): string | undefined {
  const line = whole
    ? /^.*?Graphics Adapter(?:[ \t]+(?!Vendor\b)(.*?))?[ \t]*\r?\n/m
    : /^.*?Graphics Adapter(?:[ \t]+(?!Vendor\b)(.*?))?[ \t]*\r?$/m;
  const match = line.exec(log);
  if (match === null) return undefined;
  const adapter = (match[1] ?? "").trim();
  return adapter.startsWith(TRANSLATOR_PREFIX) && adapter.endsWith(")")
    ? adapter.slice(TRANSLATOR_PREFIX.length, -1)
    : adapter;
}

/** why: ADR 0120 §5: the host GPU is usable when the adapter the emulator names is a name and no software renderer. */
export function judgeAdapter(adapter: string): HostGpuVerdict {
  if (adapter === "" || adapter.toUpperCase() === "N/A") {
    return { reason: "the emulator's log names no graphics adapter", usable: false };
  }
  if (SOFTWARE_ADAPTERS.some((name) => adapter.toLowerCase().includes(name))) {
    return { reason: `the emulator drew with ${adapter}`, usable: false };
  }
  return { detail: adapter, usable: true };
}

/** why: ADR 0120 §5: the trial boot says the host GPU does not work; the emulator is stopped and the make starts again under `auto`. */
export class HostGpuRefused extends Error {
  constructor(
    readonly reason: string,
    readonly output: readonly string[],
  ) {
    super(reason);
    this.name = "HostGpuRefused";
  }
}

export function cutDetail(text: string): string {
  return text.slice(0, DETAIL_MAX_LENGTH);
}

export interface HostGpuOptions {
  /** why: `android.emulator.headless` and `gpu` as configured, `gpu` possibly `host-if-usable`. */
  readonly configured: Graphics;
  readonly clock: Clock;
  readonly emulatorVersion: () => Promise<string>;
  readonly onChecked: ((diagnostic: HostGpuCheckedDiagnostic) => void) | undefined;
  readonly table: AndroidHostGpuTable;
}

/** why: ADR 0120 §4: the one place `host-if-usable` becomes `host` or `auto`, from the answer kept for this emulator version and `headless`. */
export class HostGpu {
  readonly #options: HostGpuOptions;

  constructor(options: HostGpuOptions) {
    this.#options = options;
  }

  get headless(): boolean {
    return this.#options.configured.headless;
  }

  get ifUsable(): boolean {
    return this.#options.configured.gpu.trim() === HOST_IF_USABLE;
  }

  /** why: the graphics the worker's settings ask for now; `undefined` when the mode is `host-if-usable` and no answer exists yet, so no seed is current and the next make is the trial. */
  async wanted(): Promise<Graphics | undefined> {
    const { configured } = this.#options;
    const gpu = configured.gpu.trim();
    if (gpu !== HOST_IF_USABLE) return { headless: configured.headless, gpu };
    const answer = this.#options.table.find(
      hostGpuVersionKey(await this.#options.emulatorVersion()),
      configured.headless,
    );
    if (answer === undefined) return undefined;
    return { headless: configured.headless, gpu: answer.usable ? "host" : "auto" };
  }

  /** why: I4: the "not usable" answer `doctor` warns of, for the current emulator version and `headless`; none when the mode is not `host-if-usable`, and no version is asked for while no such answer exists. */
  async notUsable(): Promise<HostGpuRow | undefined> {
    const { configured, table } = this.#options;
    if (configured.gpu.trim() !== HOST_IF_USABLE || !table.hasNotUsable(configured.headless)) {
      return undefined;
    }
    const answer = table.find(
      hostGpuVersionKey(await this.#options.emulatorVersion()),
      configured.headless,
    );
    return answer?.usable === false ? answer : undefined;
  }

  /** why: I3: a seed boot under the host GPU of a worker on `host-if-usable` that exits or runs out of time says, after its own error, which setting turns the GPU off; the error keeps its type and cause, so a caller that tests for either still does. An operator's own `host` gets no such sentence. */
  nameSetting(error: unknown, graphics: Graphics): void {
    if (!this.ifUsable || graphics.gpu !== "host") return;
    if (error instanceof BootTimeoutError || error instanceof EmulatorExitedError) {
      error.message = `${error.message}\n${HOST_GPU_HINT}`;
    }
  }

  /** why: what an AVD with no record starts under: the wanted graphics, with no answer yet the configured window and `auto`. */
  async launchGraphics(): Promise<Graphics> {
    return (await this.wanted()) ?? { headless: this.headless, gpu: "auto" };
  }

  /** why: the version a trial is keyed by, read before its boot, so an emulator upgraded while it runs keeps the answer under the version that was tried. */
  async versionKey(): Promise<string> {
    return hostGpuVersionKey(await this.#options.emulatorVersion());
  }

  /** why: the answer is kept and the check is announced, once per check, under the version key read before the trial. */
  record(
    emulatorVersion: string,
    usable: boolean,
    detail: string,
    output: readonly string[] = [],
  ): void {
    const kept = cutDetail(detail);
    this.#options.table.insert({
      checkedAt: this.#options.clock.now(),
      detail: kept,
      emulatorVersion,
      headless: this.headless,
      usable,
    });
    this.#options.onChecked?.({
      detail: kept,
      emulatorVersion,
      kind: "host-gpu-checked",
      usable,
      ...(output.length === 0 ? {} : { output }),
    });
  }
}
