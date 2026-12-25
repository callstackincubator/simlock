import { InsufficientDiskSpaceError, type Platform } from "../driver-api/index.js";
import type { ComponentFootprint } from "../driver-api/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";

export interface InstallSpaceOptions {
  readonly filesystem: Pick<Filesystem, "diskAt">;
  /** why: a function, because the setting applies as it is saved (`diskPressure.freeBytesThreshold`). */
  readonly keepFreeBytes: () => number;
}

export interface InstallRoom {
  /** why: names the disk, so two platforms with the same id share its space. */
  readonly id: string;
  readonly freeBytes: number;
  readonly keepFreeBytes: number;
  readonly fits: (bytes: number) => boolean;
}

interface RunningInstall {
  readonly name: string;
  readonly bytes: number;
}

interface Disk {
  /** why: what was free when the first of the running installs started, less what the ones that ended since have kept. */
  freeBytes: number;
  readonly running: Set<RunningInstall>;
}

/** why: ends the reservation once: `nothing` when no component was put on the disk, else the bytes it keeps there, or `unknown` when the driver could not measure them. */
export type ReleaseInstallSpace = (kept: number | "nothing" | "unknown") => void;

// why: a measured size adds up file lengths; the folders and part-filled blocks around them take a little more.
const UNMEASURED_BYTES = 1024 ** 2;

/**
 * why: ADR 0148 §5 and §6: the disk space the running installs still need, per disk and not per folder,
 * whatever their platform. Two checks of free space alone can both pass and fill the disk together.
 * What a running install has written is in both figures, so the lower one is taken, never both:
 * the space free now, and the space free at the start less every running install's whole need.
 * The check and the record run with no `await` between them, so two installs cannot both
 * be given the same space. An install that does not fit is refused, and never waits.
 */
export class InstallSpace {
  readonly #disks = new Map<string, Disk>();

  constructor(private readonly options: InstallSpaceOptions) {}

  /** why: what `reserve` would count with now, and its own answer for a need of `bytes`, so a list never says that something fits which an install then refuses. */
  async room(path: string): Promise<InstallRoom> {
    const { freeBytes: freeNow, id } = await this.options.filesystem.diskAt(path);
    const { available } = this.#counted(id, freeNow);
    const keepFreeBytes = this.options.keepFreeBytes();
    return {
      fits: (bytes) => leavesRoom(available, bytes, keepFreeBytes),
      freeBytes: available,
      id,
      keepFreeBytes,
    };
  }

  #counted(id: string, freeNow: number) {
    const disk: Disk = this.#disks.get(id) ?? { freeBytes: freeNow, running: new Set() };
    const beside = [...disk.running];
    const needed = beside.reduce((sum, install) => sum + install.bytes, 0);
    return { available: Math.max(0, Math.min(freeNow, disk.freeBytes - needed)), beside, disk };
  }

  async reserve(
    platform: Platform,
    component: string,
    footprint: ComponentFootprint,
  ): Promise<ReleaseInstallSpace> {
    const { freeBytes: freeNow, id } = await this.options.filesystem.diskAt(footprint.path);
    const { available, beside, disk } = this.#counted(id, freeNow);
    const keepFreeBytes = this.options.keepFreeBytes();
    if (!leavesRoom(available, footprint.bytes, keepFreeBytes)) {
      throw new InstallDoesNotFitError(platform, component, footprint, {
        available,
        beside,
        keepFreeBytes,
      });
    }
    const install = { bytes: footprint.bytes, name: `${platform} ${component}` };
    disk.running.add(install);
    this.#disks.set(id, disk);
    return (kept) => {
      if (!disk.running.delete(install)) return;
      if (kept === "unknown") disk.freeBytes -= install.bytes;
      else if (kept !== "nothing") disk.freeBytes -= kept + UNMEASURED_BYTES;
      if (disk.running.size === 0) this.#disks.delete(id);
    };
  }
}

function leavesRoom(freeBytes: number, neededBytes: number, keepFreeBytes: number): boolean {
  return freeBytes - neededBytes >= keepFreeBytes;
}

class InstallDoesNotFitError extends InsufficientDiskSpaceError {
  constructor(
    platform: Platform,
    component: string,
    footprint: ComponentFootprint,
    counted: {
      readonly available: number;
      readonly beside: readonly RunningInstall[];
      readonly keepFreeBytes: number;
    },
  ) {
    super(platform, footprint.bytes, counted.available);
    const needs = footprint.estimated
      ? `about ${atLeast(footprint.bytes)} (an estimate: its real size could not be read)`
      : atLeast(footprint.bytes);
    const beside = counted.beside
      .map((install) => `${install.name} (${atLeast(install.bytes)})`)
      .join(" and ");
    this.message =
      `Not enough free disk space to install ${platform} ${component}: it needs ${needs}, and ` +
      `${atLeast(counted.keepFreeBytes)} must stay free (diskPressure.freeBytesThreshold), but ` +
      `only ${atMost(counted.available)} is free` +
      (beside === "" ? "" : ` beside what is being installed: ${beside}`);
  }
}

// why: a need is rounded up and free space down, so a refusal never reads as if the install fitted.
function atLeast(bytes: number): string {
  return `${(Math.ceil((bytes / 1024 ** 3) * 10) / 10).toFixed(1)} GiB`;
}

function atMost(bytes: number): string {
  return `${(Math.floor((bytes / 1024 ** 3) * 10) / 10).toFixed(1)} GiB`;
}
