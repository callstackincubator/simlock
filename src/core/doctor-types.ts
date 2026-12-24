import type { EventBus } from "../bus/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { Config } from "./config/index.js";
import type { DeviceOperationClaims } from "./device-operation-claims.js";
import type {
  DeviceState,
  Platform,
  Driver,
  DriverDevice,
  DriverRejection,
  DriverRejectionReason,
  DriverSource,
  PrerequisiteCheck,
} from "../driver-api/index.js";
import type { CapacityReader, LeaseExpirer, WarmPoolReader } from "./core-ports.js";
import type { Registry } from "./registry.js";
import type { SerializedDecision } from "./domain/index.js";
import type { StartupRead } from "./startup-read.js";
import type { IosModes } from "./ios-modes.js";

export type DoctorFinding =
  | {
      readonly kind: "registry-device-missing";
      readonly deviceId: string;
      readonly platform: Platform;
    }
  | { readonly kind: "orphan-device"; readonly device: DriverDevice; readonly platform: Platform }
  | { readonly kind: "orphan-process"; readonly device: DriverDevice; readonly platform: Platform }
  | { readonly kind: "expired-live-lease"; readonly leaseId: string; readonly deviceId: string }
  | {
      readonly kind: "foreign-state-change";
      readonly deviceId: string;
      readonly platform: Platform;
      readonly expected: "running" | "stopped";
      readonly observed: "running" | "stopped";
    }
  | {
      readonly kind: "foreign-provenance-change";
      readonly deviceId: string;
      readonly platform: Platform;
      readonly detail: ProvenanceDrift;
    }
  | {
      readonly kind: "driver-unavailable";
      readonly platform: Platform;
      readonly reason: DriverRejectionReason;
      readonly detail: string;
    }
  | {
      readonly kind: "legacy-device";
      readonly deviceId: string;
      readonly platform: Platform;
      readonly device: DriverDevice;
      readonly path?: string;
    }
  | {
      readonly kind: "stalled-transition";
      readonly deviceId: string;
      readonly platform: Platform;
      readonly state: "provisioning" | "reclaiming";
      readonly enteredAt: number;
      readonly ageMs: number;
      readonly thresholdMs: number;
    }
  | {
      readonly kind: "driver-advisory";
      readonly platform: Platform;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "prerequisite-missing";
      readonly platform: Platform;
      readonly prerequisite: string;
      readonly message: string;
      readonly remedy: string;
    }
  | {
      /**
       * why: the worker's service names a Node or `main.js` that is gone. Like
       * `driver-advisory` it is not drift: `--fix` never acts on it, and `doctor.reconciled` does not carry it.
       */
      readonly kind: "service-broken";
      readonly manager: "launchd" | "systemd" | "task-scheduler";
      readonly name: string;
      readonly missing: readonly string[];
      readonly remedy: string;
    }
  | {
      /** why: ADR 0134 §6: the worker's service starts before anyone logs in, and `setting` asks for windows. Like `service-broken` it is not drift, and `--fix` never acts on it. */
      readonly kind: "boot-service-needs-screen";
      readonly name: string;
      readonly setting: string;
      readonly message: string;
      readonly remedy: string;
    }
  | {
      readonly kind: "warm-pool-target-unreachable";
      readonly platform?: Platform;
      readonly target: string;
      readonly reason: "runtime-missing" | "unknown-model" | "mode-unavailable" | "over-limit";
      readonly message: string;
      readonly remedy: string;
    }
  | {
      readonly kind: "tag-names-absent-backend";
      readonly key: string;
      readonly tag: string;
      readonly message: string;
      readonly remedy: string;
    }
  | {
      readonly kind: "module-unavailable" | "module-advisory";
      readonly module: string;
      readonly message: string;
      readonly remedy: string;
    };

/**
 * why: the service manager's answer for this role's service, injected so the core checks no path
 * itself; `check` returns the paths the service names that are gone, none when whole or absent,
 * the name of the service it found, which a macOS service that starts at boot has of its own, and
 * whether it is one.
 */
export interface ServiceCheck {
  readonly manager: "launchd" | "systemd" | "task-scheduler";
  readonly name: string;
  readonly check: () => Promise<{
    readonly name: string;
    readonly missing: readonly string[];
    readonly atBoot?: true;
  }>;
}

export type OptionalModuleFinding = Extract<
  DoctorFinding,
  { readonly kind: "module-unavailable" | "module-advisory" }
>;

export type ProvenanceDrift = "erased" | "mark-mismatch" | "durable-mark-missing";

export type OrphanDeviceFinding = Extract<DoctorFinding, { readonly kind: "orphan-device" }>;

export interface DoctorReport {
  readonly findings: readonly DoctorFinding[];
  readonly sources: readonly DoctorSource[];
}

export interface DoctorSource extends Omit<DriverSource, "id"> {
  readonly platform: Platform;
  readonly baselineName?: string;
  readonly baselineVersion?: number;
}

/** why: the baselines the worker holds name their sources and are checked for staleness before a report. */
export interface DoctorBaselines {
  checkStale(): Promise<void>;
  nameSources(sources: readonly DriverSource[]): readonly (DriverSource & {
    readonly baselineName?: string;
    readonly baselineVersion?: number;
  })[];
}

export interface DoctorQuarantine {
  enterFromStalledTransition(deviceId: string, findingState: DeviceState): Promise<boolean>;
}

export type DoctorConfig = Pick<Config, "stalledTransition" | "warmPool"> & {
  readonly android: Pick<Config["android"], "virtualDevices">;
  /** why: under `never` the worker refuses every `component install`, so a remedy must not name one (#2594). */
  readonly downloads: Pick<Config["downloads"], "policy">;
  /** why: `modes` is the list a `mode-unavailable` finding names (ADR 0082 §2). */
  readonly ios: Pick<Config["ios"], "modes" | "virtualDevices">;
};

export interface DoctorOptions {
  readonly clock: Clock;
  readonly config: DoctorConfig;
  /**
   * why: The decision section every registry write of this daemon is made in. A write made outside it
   * can land on top of a concurrent one that read the registry before it, and undo it.
   */
  readonly baselines?: DoctorBaselines;
  readonly decisions: Pick<SerializedDecision, "run">;
  readonly drivers: readonly Driver[];
  readonly eventBus: EventBus;
  readonly leaseExpirer?: LeaseExpirer;
  readonly quarantine?: DoctorQuarantine;
  readonly claims?: Pick<DeviceOperationClaims, "isClaimed">;
  readonly driverRejections?: readonly DriverRejection[];
  readonly logger?: Logger;
  /** why: absent, `ios.modes` is what the worker serves. */
  readonly iosModes?: IosModes;
  /** why: reported even when the platform's driver was refused, since these come from outside it. */
  readonly platformAdvisories?:
    | (() => readonly {
        readonly platform: Platform;
        readonly code: string;
        readonly message: string;
      }[])
    | undefined;
  readonly optionalModules?:
    | (() => readonly OptionalModuleFinding[] | Promise<readonly OptionalModuleFinding[]>)
    | undefined;
  /** why: ADR 0102 §5: every backend with a virtual part the registry defines, with its platform, and the tag lists the operator wrote (`key` is the config key), so a tag equal to a backend this worker does not run is a finding. A phone's backend id is no tag. */
  readonly backendTags?:
    | {
        readonly backends: readonly { readonly id: string; readonly platform: Platform }[];
        readonly lists: readonly { readonly key: string; readonly tags: readonly string[] }[];
      }
    | undefined;
  readonly warmPool?: {
    readonly figures: WarmPoolReader["figures"];
    readonly runningCapacity: () => CapacityReader["runningCapacity"];
  };
  readonly prerequisiteChecks?: readonly PrerequisiteCheck[];
  readonly serviceCheck?: ServiceCheck | undefined;
  /** why: the config keys that make a driver show its devices in a window; core reads no driver's own keys, so the daemon names them. */
  readonly windowSettings?: readonly string[] | undefined;
  readonly runningPlatforms?: () => readonly Platform[];
  readonly registry: Registry;
}

export interface DoctorReconcileOptions {
  readonly fix?: boolean;
  readonly read?: StartupRead;
  /**
   * why: deliberately not part of `fix`: someone already running `doctor --fix` unattended in
   * CI must not acquire a destructive behaviour by upgrading (ADR 0001, decision 6).
   */
  readonly purgeOrphans?: boolean;
  readonly prerequisites?: boolean;
}

export function key(platform: string, deviceId: string): string {
  return `${platform}:${deviceId}`;
}
