import { AVD_BACKEND, BackendRejectedError } from "../../driver-api/index.js";
import { REDROID_BACKEND } from "../../shared/android-backends/index.js";
import type { AndroidBackend } from "./backend.js";
import type { AndroidDriver } from "./index.js";
import { REDROID_SAVE_REFUSAL, startRedroidBackend } from "./redroid/index.js";

/** why: ADR 0102 §1: one way to start a backend an operator may list, so the platform driver starts each listed id in order and a backend that cannot start costs only itself (it throws `BackendRejectedError`). */
export interface AndroidBackendFactory {
  readonly id: string;
  /** why: whether a lease request may name an image tag on this backend. */
  readonly imageTags?: boolean;
  /** why: I10: what `baseline save` answers for a device of this backend while the backend is not running; a backend whose devices can be saved leaves it out. */
  readonly saveRefusal?: string;
  start(phones: AndroidDriver): Promise<AndroidBackend>;
  /** why: how the backend loads when only its cleanup verbs are wanted (ADR 0102 §4); a backend that leaves it out loads as it starts. */
  startDrained?(phones: AndroidDriver): Promise<AndroidBackend>;
}

// why: the emulator backend is the phone part itself: one driver holds the adb server, the owned root and the emulators, and the SDK may hold adb and not the emulator.
const avdBackend: AndroidBackendFactory = {
  id: AVD_BACKEND,
  imageTags: true,
  start: async (phones) => {
    if (!phones.sdkComplete) {
      throw new BackendRejectedError(
        "sdk-incomplete",
        "the Android SDK lacks the emulator or the command-line tools",
      );
    }
    return phones;
  },
  // why: cleanup stops an emulator by its path and deletes its folder: it needs adb, not the emulator program.
  startDrained: async (phones) => phones,
};

// why: ADR 0102 §7: a Redroid backend runs only while the operator's Docker engine answers as Linux; the platform driver's supervisor asks again every 30 s.
const redroidBackend: AndroidBackendFactory = {
  id: REDROID_BACKEND,
  saveRefusal: REDROID_SAVE_REFUSAL,
  start: async (phones: AndroidDriver) => startRedroidBackend(phones.redroidBackendOptions()),
};

export const androidBackendFactories: readonly AndroidBackendFactory[] = [
  avdBackend,
  redroidBackend,
];
