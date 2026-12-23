import { join } from "node:path";

import { DriverCrashError } from "../../../../driver-api/index.js";
import { isMissingPathError, type Filesystem } from "../../../../ports/filesystem/index.js";
import type { IdGenerator } from "../../../../ports/ids/index.js";
import type { AdbTools } from "./adb-tools.js";
import type { AndroidDriverData, SystemImage } from "./data.js";
import { containsForbiddenCharacter, type DeviceProfile } from "../../device-profile-source.js";
import { isPlayStoreImage } from "../../image-fit.js";

export const MARK_READ_TIMEOUT_MS = 5_000;
// why: without the write's `sync` an unclean guest restart loses the mark, and the lease ends as erased (#2686); `sync` flushes the whole guest, so the write gets its own 20 s, on top of a confirm's.
const MARK_WRITE_TIMEOUT_MS = 20_000;
export const ERASABLE_MARK_READ_BYTES = 4096;
export const ERASABLE_MARK_PATH = "/data/local/tmp/simlock-mark.json";
const DURABLE_MARK_KEY = "simlock.mark";
const HEADLESS_KEY = "simlock.headless";
const GPU_KEY = "simlock.gpu";

/** why: ADR 0120 §2: a source made before the record has the defaults of its time, a window and `gpu: auto`, whatever today's defaults are. */
const LEGACY_GRAPHICS: Graphics = { headless: false, gpu: "auto" };

/** why: the `-gpu` modes a source made before the record may have been made under, besides the configured one; the stored hash cannot be read back, so each is tried against it. */
const LEGACY_GPU_MODES = [
  "auto",
  "host",
  "software",
  "lavapipe",
  "swiftshader",
  "swangle",
  "swiftshader_indirect",
  "angle_indirect",
];

export function sameGraphics(left: Graphics, right: Graphics): boolean {
  return left.headless === right.headless && left.gpu === right.gpu;
}

/** why: the window and GPU mode an emulator was started under: what a snapshot saved under them needs again. */
export interface Graphics {
  readonly headless: boolean;
  readonly gpu: string;
}

export interface AvdConfigOptions {
  readonly adb: string;
  readonly adbTools: AdbTools;
  readonly filesystem: Filesystem;
  readonly idGenerator: IdGenerator;
  /** why: `android.emulator.headless` and `gpu` as configured; `graphicsOf` tries the configured `gpu` among the modes an older source's hash may have been made under. */
  readonly graphics: Graphics;
  /** why: `android.emulator.cores`; unset leaves the profile's own count. */
  readonly cores: number | undefined;
  /** why: inputs only a seed's hash takes, so a saved baseline made before one stays usable (#1586). */
  readonly seedOnlyInputs: readonly string[];
}

export class AvdConfig {
  readonly #options: AvdConfigOptions;
  readonly #configuredGpu: string;

  constructor(options: AvdConfigOptions) {
    this.#configuredGpu = options.graphics.gpu;
    // why: a record is read back trimmed, so the configured mode is trimmed once here, where the recorded, compared and hashed values all come from.
    this.#options = {
      ...options,
      graphics: { ...options.graphics, gpu: options.graphics.gpu.trim() },
    };
  }

  async applyLibraryProfile(
    folder: string,
    profile: Extract<DeviceProfile, { readonly kind: "library" }>,
    image: SystemImage,
  ): Promise<void> {
    await this.#mergeConfigIniLines(
      folder,
      {
        ...profile.hardware,
        "PlayStore.enabled": profile.playStore && isPlayStoreImage(image) ? "yes" : "no",
      },
      (line) => !isSeedHardwareLine(line),
    );
    const bootPropPath = join(folder, "boot.prop");
    const properties = Object.entries(profile.bootProperties);
    if (properties.length > 0) {
      await this.#options.filesystem.writeFileAtomic(
        bootPropPath,
        `${properties.map(([key, value]) => `${key}=${value}`).join("\n")}\n`,
      );
    } else if (await this.#options.filesystem.exists(bootPropPath)) {
      await this.#options.filesystem.rm(bootPropPath);
    }
  }

  /** why: a source records the graphics it was made under in its own `config.ini`, so every copy of it carries them (ADR 0120 §1). */
  async recordGraphics(folder: string, graphics: Graphics): Promise<void> {
    const { headless, gpu } = graphics;
    await this.#mergeConfigIniLines(folder, { [HEADLESS_KEY]: String(headless), [GPU_KEY]: gpu });
  }

  async applyHardwareProperties(
    folder: string,
    properties: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.#mergeConfigIniLines(folder, properties);
  }

  /**
   * why: `android.emulator.cores` is written into config.ini rather than passed as `-cores`, since a
   * snapshot saved under one core count does not load under another flag.
   */
  async applyCores(folder: string): Promise<void> {
    if (this.#options.cores === undefined) return;
    await this.#mergeConfigIniLines(folder, { "hw.cpu.ncore": String(this.#options.cores) });
  }

  /**
   * why: What a source's boot snapshot depends on. A mismatch against the hash stored with the
   * source makes it stale; the graphics it names are the ones the source records, always.
   */
  async currentConfigHash(
    folder: string,
    imageIdentity: string,
    kind: "seed" | "baseline",
    knownEmulatorVersion: string | undefined,
    graphics: Graphics,
  ): Promise<string> {
    const [emulatorVersion, config] = await Promise.all([
      knownEmulatorVersion ?? this.#options.adbTools.emulatorVersion(),
      this.#avdConfig(folder),
    ]);
    return this.#hash({ config, emulatorVersion, graphics, imageIdentity, kind, legacy: false });
  }

  /**
   * why: ADR 0120 §1 and §2: the graphics a source has. One that records them has those, when its
   * hash still holds; one made before the record has the graphics its hash was made under, among
   * the defaults of that time and every window and known mode, and none when no one matches (it
   * is stale).
   */
  async graphicsOf(
    folder: string,
    imageIdentity: string,
    kind: "seed" | "baseline",
    emulatorVersion: string,
    storedHash: string,
  ): Promise<Graphics | undefined> {
    const [config, recorded] = await Promise.all([
      this.#avdConfig(folder),
      readRecordedGraphics(this.#options.filesystem, folder),
    ]);
    const hashed = (graphics: Graphics, legacy: boolean) =>
      this.#hash({ config, emulatorVersion, graphics, imageIdentity, kind, legacy }) === storedHash;
    if (recorded !== undefined) return hashed(recorded, false) ? recorded : undefined;
    // why: a source made before the trim was hashed under the configured mode as written, padding included.
    const modes = [...LEGACY_GPU_MODES, this.#options.graphics.gpu, this.#configuredGpu];
    const candidates = [
      LEGACY_GRAPHICS,
      ...[true, false].flatMap((headless) => modes.map((gpu) => ({ headless, gpu }))),
    ];
    const found = candidates.find((graphics) => hashed(graphics, true));
    return found === undefined ? undefined : { ...found, gpu: found.gpu.trim() };
  }

  #hash(input: {
    readonly config: string;
    readonly emulatorVersion: string;
    readonly graphics: Graphics;
    readonly imageIdentity: string;
    readonly kind: "seed" | "baseline";
    readonly legacy: boolean;
  }): string {
    const { graphics } = input;
    const named =
      input.legacy && sameGraphics(graphics, LEGACY_GRAPHICS)
        ? []
        : [`headless=${String(graphics.headless)}`, `gpu=${graphics.gpu}`];
    const { cores } = this.#options;
    return stableHash([
      input.imageIdentity,
      input.emulatorVersion,
      input.config,
      ...named,
      ...(cores === undefined ? [] : [`cores=${cores}`]),
      ...(input.kind === "seed" ? this.#options.seedOnlyInputs : []),
    ]);
  }

  async #avdConfig(folder: string): Promise<string> {
    try {
      const contents = await this.#options.filesystem.readFile(join(folder, "config.ini"));
      return (
        contents
          .split(/\r?\n/)
          .filter((line) => /^(image\.sysdir\.1|hw\.|disk\.dataPartition\.)/.test(line))
          // why: `avdmanager` writes `hw.device.hash2` into every AVD in the home, and the emulator
          // ignores it, so counting it would make every seed stale.
          .filter((line) => !line.startsWith("hw.device.hash2="))
          .sort()
          .join("\n")
      );
    } catch {
      return "";
    }
  }

  /**
   * why: Writes the same provenance token into both regions of the mark: the durable
   * `simlock.mark` key in `config.ini` (host-side, survives an erase) and the erasable
   * `/data/local/tmp/simlock-mark.json` file on the device (destroyed by an erase). Must be
   * called after every readiness transition -- see the call sites in `makeReady`.
   */
  async writeMark(data: AndroidDriverData): Promise<void> {
    const token = this.#options.idGenerator.generate();
    await Promise.all([
      this.#writeDurableMark(this.#options.adbTools.avdFolder(data), token),
      this.#writeErasableMark(data.serial, token),
    ]);
  }

  async #writeDurableMark(folder: string, token: string): Promise<void> {
    await this.#mergeConfigIniLines(folder, { [DURABLE_MARK_KEY]: token });
  }

  async #mergeConfigIniLines(
    folder: string,
    entries: Readonly<Record<string, string>>,
    keepLine: (line: string) => boolean = () => true,
  ): Promise<void> {
    for (const [key, value] of Object.entries(entries)) {
      if (containsForbiddenCharacter(key) || containsForbiddenCharacter(value)) {
        throw new DriverCrashError(
          `Refusing to merge config.ini entry with a line break or NUL (key ${JSON.stringify(key)})`,
        );
      }
    }
    const path = join(folder, "config.ini");
    let contents: string;
    try {
      contents = await this.#options.filesystem.readFile(path);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      contents = "";
    }
    const lines = (contents === "" ? [] : contents.replace(/\r?\n$/, "").split(/\r?\n/)).filter(
      keepLine,
    );
    for (const [key, value] of Object.entries(entries)) {
      const line = `${key}=${value}`;
      // why: the emulator rewrites `config.ini` with spaces around `=` (`simlock.gpu = host`); a line of either form is the key's, so one is left.
      const existingIndex = lines.findIndex((entry) => {
        const separator = entry.indexOf("=");
        return separator !== -1 && entry.slice(0, separator).trim() === key;
      });
      if (existingIndex >= 0) {
        lines[existingIndex] = line;
      } else {
        lines.push(line);
      }
    }
    await this.#options.filesystem.writeFileAtomic(path, `${lines.join("\n")}\n`);
  }

  async #writeErasableMark(serial: string, token: string): Promise<void> {
    const payload = JSON.stringify({ token });
    await this.#options.adbTools.runOrThrow(
      this.#options.adb,
      ["-s", serial, "shell", `echo '${payload}' > ${ERASABLE_MARK_PATH} && sync`],
      { timeoutMs: MARK_WRITE_TIMEOUT_MS },
    );
  }

  async readDurableMark(folder: string): Promise<string | undefined> {
    try {
      const contents = await this.#options.filesystem.readFile(join(folder, "config.ini"));
      const line = contents
        .split(/\r?\n/)
        .find((entry) => entry.startsWith(`${DURABLE_MARK_KEY}=`));
      const value = line?.slice(`${DURABLE_MARK_KEY}=`.length).trim();
      return value === undefined || value === "" ? undefined : value;
    } catch {
      return undefined;
    }
  }
}

/** why: read tolerantly, since the emulator rewrites `config.ini` with spaces around `=` (`simlock.gpu = host`); a missing or unreadable record reads as none. */
export async function readRecordedGraphics(
  filesystem: Filesystem,
  folder: string,
): Promise<Graphics | undefined> {
  try {
    const contents = await filesystem.readFile(join(folder, "config.ini"));
    const [headless] = iniValues(contents, /^simlock\.headless$/);
    const [gpu] = iniValues(contents, /^simlock\.gpu$/);
    if ((headless !== "true" && headless !== "false") || gpu === undefined) return undefined;
    return { headless: headless === "true", gpu };
  } catch {
    return undefined;
  }
}

export function iniValues(contents: string, key: RegExp): string[] {
  return contents.split(/\r?\n/).flatMap((line) => {
    const separator = line.indexOf("=");
    if (separator === -1 || !key.test(line.slice(0, separator).trim())) return [];
    const value = line.slice(separator + 1).trim();
    return value === "" ? [] : [value];
  });
}

export function parseErasableMark(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as { readonly token?: unknown };
    return typeof parsed.token === "string" ? parsed.token : undefined;
  } catch {
    return undefined;
  }
}

function isSeedHardwareLine(line: string): boolean {
  return (
    (line.startsWith("hw.") && !line.startsWith("hw.cpu.arch=")) ||
    line.startsWith("vm.heapSize=") ||
    line.startsWith("skin.")
  );
}

export function assertLibraryProfileWritable(
  profile: Extract<DeviceProfile, { readonly kind: "library" }>,
): void {
  for (const [key, value] of [
    ...Object.entries(profile.hardware),
    ...Object.entries(profile.bootProperties),
  ]) {
    if (containsForbiddenCharacter(key) || containsForbiddenCharacter(value)) {
      throw new DriverCrashError(
        `Refusing library profile ${JSON.stringify(profile.name)}: ${JSON.stringify(key)} holds a line break or NUL`,
      );
    }
  }
}

function stableHash(parts: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const character of parts.join("\u0000")) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
