import { fileURLToPath } from "node:url";

import type { Config } from "../core/config/index.js";
import type { IosModes } from "../core/index.js";
import type { DeviceMode } from "../driver-api/index.js";
import {
  type Simslim,
  type SimslimOptions,
  type SimslimWarning,
  startSimslim,
} from "../simslim/index.js";

/** why: the program the package ships for each processor a Mac has; no setting names another (ADR 0133 §3). */
function packagedSimslim(arch: string): string {
  const name = arch === "arm64" ? "simslim-darwin-arm64" : "simslim-darwin-amd64";
  return fileURLToPath(new URL(`../vendor/simslim/${name}`, import.meta.url));
}

export interface IosSlimming {
  /** why: what the iOS driver is handed; `undefined` on a worker that never slims. */
  readonly slimming: Simslim | undefined;
  readonly modes: IosModes;
  readonly advisories: () => readonly (SimslimWarning & { readonly platform: "ios" })[];
  /** why: never rejects; once settled, `modes` no longer changes. */
  readonly ready: Promise<void>;
  /** why: ends a start that has not answered, so a stop during the startup does not wait for its limit; once started, a boot under way keeps its simslim. */
  readonly beginStop: () => void;
  readonly stop: () => void;
}

/** why: simslim beside `ios.modes`: the one place that says which iOS modes the worker serves, for leasing, the warm pool, doctor and the catalog alike (ADR 0133 §4). */
export function iosSlimming(
  configured: readonly DeviceMode[],
  slimming: Simslim | undefined,
): IosSlimming {
  const unavailable = () =>
    configured.includes("slim") && slimming?.unavailable !== undefined
      ? `simslim could not run (${slimming.unavailable})`
      : undefined;
  let answered = false;
  const ready = (slimming?.ready ?? Promise.resolve()).then(() => {
    answered = true;
  });
  return {
    beginStop: () => {
      if (!answered) slimming?.stop();
    },
    advisories: () =>
      (slimming?.warnings ?? []).map((warning) => ({ ...warning, platform: "ios" as const })),
    modes: {
      get served() {
        return unavailable() === undefined
          ? configured
          : configured.filter((mode) => mode !== "slim");
      },
      get slimUnavailable() {
        return unavailable();
      },
    },
    ready,
    slimming,
    stop: () => slimming?.stop(),
  };
}

/** why: simslim only runs on a Mac whose worker may serve slim iOS simulators (ADR 0133 §4). */
export function startIosSlimming(
  ios: Config["ios"],
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
  options: Omit<SimslimOptions, "program">,
): Simslim | undefined {
  if (host.platform !== "darwin" || !ios.modes.includes("slim")) return undefined;
  return startSimslim({ ...options, program: packagedSimslim(host.arch) });
}
