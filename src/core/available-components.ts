import type {
  ComponentOffer,
  Driver,
  DriverRejection,
  NoComponents,
  OfferedComponent,
  Platform,
  PrerequisiteCheck,
} from "../driver-api/index.js";
import type { Logger } from "../ports/logging/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { stableError } from "../shared/stable-error/index.js";
import { DRIVER_RETRY_REMEDY, driverUnavailableFindings } from "./doctor-findings.js";
import type { DriverCatalog } from "./driver-catalog.js";
import type { InstallSpace } from "./install-space.js";

const PLATFORMS: readonly Platform[] = ["ios", "android"];
/** why: the contract's own bound; a tool's error message inside a sentence can be of any length. */
const TEXT_MAX_LENGTH = 2_000;
const NOTICES_MAX = 8;
const COMPONENTS_MAX = 100;
const VERSION_MAX_LENGTH = 64;

export interface AvailableComponent {
  readonly version: string;
  /** why: what an install needs at its most, which can be more than the component keeps afterwards. */
  readonly installBytes: number;
  readonly estimated: boolean;
  readonly installed: boolean;
  /** why: whether an install would be let through for its space now; true of one that is installed, which needs none. */
  readonly fits: boolean;
}

export interface AvailableOnPlatform {
  readonly platform: Platform;
  readonly versions: readonly AvailableComponent[];
  readonly notices: readonly string[];
  readonly disk?: {
    readonly id: string;
    readonly freeBytes: number;
    readonly keepFreeBytes: number;
  };
  /** why: set exactly when `versions` is empty. */
  readonly unavailable?: NoComponents & {
    /** why: the estimate an install by name is counted with, where one can still work; `disk` is then set too. */
    readonly installBytes?: number;
  };
}

export interface AvailableComponentsOptions {
  readonly drivers: Pick<DriverCatalog, "select">;
  readonly driverRejections?: readonly DriverRejection[] | undefined;
  readonly logger: Logger;
  readonly prerequisiteChecks?: readonly PrerequisiteCheck[] | undefined;
  readonly space: Pick<InstallSpace, "room">;
}

/** why: ADR 0148: what each platform's driver could install now and whether it fits. A platform answers for itself, so one that fails says why and leaves the other as it is. */
export class AvailableComponents {
  constructor(private readonly options: AvailableComponentsOptions) {}

  async list(request: {
    readonly platform?: Platform | undefined;
    /** why: ADR 0148 §4: set, no vendor is asked and no platform has versions. */
    readonly refusal?: NoComponents | undefined;
    readonly signal: AbortSignal;
  }): Promise<readonly AvailableOnPlatform[]> {
    const { platform: asked, refusal, signal } = request;
    const platforms = asked === undefined ? PLATFORMS.filter((one) => this.#knows(one)) : [asked];
    return Promise.all(
      platforms.map(async (platform) => {
        if (refusal !== undefined) return nothing(platform, refusal);
        const [driver] = this.options.drivers.select(platform);
        if (driver === undefined) {
          return nothing(platform, await this.#whyNoDriver(platform));
        }
        try {
          return await this.#offered(driver, signal);
        } catch (error: unknown) {
          this.options.logger.warn("A driver could not say what it can install", {
            error: stableError(error),
            platform,
          });
          return nothing(platform, { code: "failed", reason: errorMessage(error) });
        }
      }),
    );
  }

  async #offered(driver: Driver, signal: AbortSignal): Promise<AvailableOnPlatform> {
    const offer = await driver.availableComponents({ signal });
    requireSendable(offer);
    if ("unavailable" in offer) {
      const answer = nothing(driver.platform, offer.unavailable);
      if (offer.byName === undefined || answer.unavailable === undefined) return answer;
      const { fits: _fits, ...disk } = await this.options.space.room(offer.byName.path);
      const unavailable = { ...answer.unavailable, installBytes: offer.byName.bytes };
      return { ...answer, disk, unavailable };
    }
    const { fits, ...disk } = await this.options.space.room(offer.path);
    return {
      disk,
      notices: offer.notices
        .slice(0, NOTICES_MAX)
        .map((notice) => notice.slice(0, TEXT_MAX_LENGTH)),
      platform: driver.platform,
      versions: offer.components.map(({ bytes, ...component }: OfferedComponent) => ({
        ...component,
        fits: component.installed || fits(bytes),
        installBytes: bytes,
      })),
    };
  }

  /** why: a platform this kind of machine never has (iOS on Linux) has no driver, no refusal and no check, and is shown only when it is asked for. */
  #knows(platform: Platform): boolean {
    const { drivers, driverRejections = [], prerequisiteChecks = [] } = this.options;
    return (
      drivers.select(platform).length > 0 ||
      [...driverRejections, ...prerequisiteChecks].some((entry) => entry.platform === platform)
    );
  }

  /** why: in the words `doctor` has for the same machine, which name the fix. */
  async #whyNoDriver(platform: Platform): Promise<NoComponents> {
    const { driverRejections = [], logger, prerequisiteChecks = [] } = this.options;
    const rejected = driverRejections.filter((rejection) => rejection.platform === platform);
    if (rejected.length > 0) {
      const details = driverUnavailableFindings(rejected).flatMap((finding) =>
        finding.kind === "driver-unavailable" ? [finding.detail] : [],
      );
      return { code: "failed", reason: details.join(" ") };
    }
    const checks = prerequisiteChecks.filter((check) => check.platform === platform);
    if (checks.length === 0) {
      return { code: "tools-missing", reason: `This machine cannot run ${platform} devices.` };
    }
    try {
      const missing = (await Promise.all(checks.map((check) => check.check()))).flat();
      if (missing.length === 0) {
        const started = "Its tools are all here, but the worker started without it.";
        return { code: "failed", reason: `${started} ${DRIVER_RETRY_REMEDY}` };
      }
      const all = missing.map(({ message, remedy }) => `${message} ${remedy}`);
      return { code: "tools-missing", reason: [...all, DRIVER_RETRY_REMEDY].join(" ") };
    } catch (error: unknown) {
      logger.warn("Could not check platform prerequisites", {
        platform,
        reason: errorMessage(error),
      });
      return {
        code: "tools-missing",
        reason: `The ${platform} tools could not be checked. Run \`simlock doctor\` to see what is missing.`,
      };
    }
  }
}

/** why: the whole answer is checked at once before it is sent, so an offer past the contract's bounds would take the other platform's answer with it. */
function requireSendable(offer: ComponentOffer): void {
  const components = "unavailable" in offer ? [] : offer.components;
  const sizes =
    "unavailable" in offer ? [offer.byName?.bytes ?? 0] : components.map(({ bytes }) => bytes);
  if (
    components.length > COMPONENTS_MAX ||
    components.some(({ version }) => version.length > VERSION_MAX_LENGTH) ||
    !sizes.every((bytes) => Number.isSafeInteger(bytes) && bytes >= 0)
  ) {
    throw new Error("The driver's list of versions is longer than it may be, or not whole");
  }
}

function nothing(platform: Platform, { code, reason }: NoComponents): AvailableOnPlatform {
  return {
    notices: [],
    platform,
    unavailable: { code, reason: reason.slice(0, TEXT_MAX_LENGTH) },
    versions: [],
  };
}
