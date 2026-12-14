import type { Clock } from "../../ports/clock/index.js";
import type { Graphics } from "./avd-config.js";
import { EmulatorBootTimeoutError, EmulatorExitedError } from "./emulator-failures.js";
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
];
/** why: the line the emulator prints when its `-port` setup fails (a console port another process holds), found in the emulator binaries of 37.2.13; that exit says nothing of the GPU. */
const PORT_HELD = "It seems too many emulator instances are running on this machine. Aborting.";
const TRANSLATOR_PREFIX = "Android Emulator OpenGL ES Translator (";

/** why: ADR 0120 §5: the answer of a host GPU check, as `doctor` and the daemon log name it. */
export interface HostGpuCheckedDiagnostic {
  readonly kind: "host-gpu-checked";
  readonly usable: boolean;
  readonly detail: string;
  readonly emulatorVersion: string;
  /** why: up to 10 lines of the emulator's log, only after a boot that exited or hung. */
  readonly output?: readonly string[];
}

/** why: what the trial reads of the emulator's log (I3): the renderer it last selected for GLES, and every adapter it named, in order. */
export interface RendererLog {
  readonly adapters: readonly string[];
  readonly glesMode: string | undefined;
}

export type HostGpuVerdict =
  | { readonly usable: true; readonly detail: string }
  | { readonly usable: false; readonly reason: string };

/** why: S2 keys an answer by the first line of `emulator -version` up to its build id, so a rebuild of one version keeps its answer. */
function hostGpuVersionKey(version: string): string {
  const firstLine = version.split(/\r?\n/)[0] ?? "";
  const buildId = firstLine.indexOf(" (build_id");
  return (buildId < 0 ? firstLine : firstLine.slice(0, buildId)).slice(0, VERSION_KEY_MAX_LENGTH);
}

/** why: I3: what the emulator's log says of its renderer; the last `gles_mode_selected` and every adapter line count, the vendor line before the adapter's is skipped. */
export function readRendererLog(log: string): RendererLog {
  const modes = [...log.matchAll(/gles_mode_selected:(\S+)/g)];
  const adapters = [...log.matchAll(/^.*?Graphics Adapter (?!Vendor )(.+)$/gm)];
  return {
    adapters: adapters.map(([, name = ""]) => {
      const adapter = name.trim();
      return adapter.startsWith(TRANSLATOR_PREFIX) && adapter.endsWith(")")
        ? adapter.slice(TRANSLATOR_PREFIX.length, -1)
        : adapter;
    }),
    glesMode: modes.at(-1)?.[1],
  };
}

/** why: ADR 0120 §5: the host GPU is usable when the boot is ready, the log says the host was selected for GLES and none of the adapters it names is a software renderer. */
export function judgeRendererLog(log: RendererLog): HostGpuVerdict {
  const { adapters, glesMode } = log;
  if (glesMode === undefined)
    return { reason: "the emulator's log names no renderer", usable: false };
  if (glesMode !== "host") return { reason: `the emulator chose ${glesMode}`, usable: false };
  const software = adapters.find((adapter) =>
    SOFTWARE_ADAPTERS.some((name) => adapter.toLowerCase().includes(name)),
  );
  if (software !== undefined) {
    return { reason: `the emulator drew with ${software}`, usable: false };
  }
  return { detail: adapters.at(-1) ?? "host", usable: true };
}

/** why: ADR 0120 §5: the first boot of a trial that says the host GPU does not work; the make is made again under `auto`. */
export class HostGpuRefused extends Error {
  constructor(
    readonly reason: string,
    readonly output: readonly string[],
  ) {
    super(reason);
    this.name = "HostGpuRefused";
  }
}

/** why: ADR 0120 §5: only a boot that exits or runs out of time says anything of the GPU; any other error (a console port another emulator holds, an AVD path of another AVD) is the make's own. */
export function refusalOfFirstBoot(
  error: unknown,
  bootTimeoutMs: number,
): HostGpuRefused | undefined {
  const ending = (lines: readonly string[]) =>
    `its log ends: ${lines.at(-1) ?? "(the emulator's log could not be read)"}`;
  if (error instanceof EmulatorExitedError) {
    if (error.logLines.some((line) => line.includes(PORT_HELD))) return undefined;
    return new HostGpuRefused(
      cutDetail(
        `the emulator exited (${error.termination}) before it booted; ${ending(error.logLines)}`,
      ),
      error.logLines,
    );
  }
  if (error instanceof EmulatorBootTimeoutError) {
    return new HostGpuRefused(
      cutDetail(
        `the first boot did not finish within ${String(bootTimeoutMs)} ms; ${ending(error.logLines)}`,
      ),
      error.logLines,
    );
  }
  return undefined;
}

function cutDetail(text: string): string {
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
