import { RuntimeMissingError, type VirtualSpec } from "../driver-api/index.js";
import { SeedSettleFailedError } from "../core/errors/index.js";
import { type SeedSettler } from "../core/index.js";
import { compareVersions, parseOsConstraint } from "../contract/grammar/index.js";
import { DispatchError, type SeedKind } from "../dispatch/index.js";
import type { DispatcherOptions, Handler } from "./dispatcher-options.js";

/** why: what `seed.make` needs of the worker: the lease's resolution of a kind, and the settler that makes and settles its seed (ADR 0090 §4). */
export interface SeedMaking {
  readonly settler: Pick<SeedSettler, "settle" | "setDrained">;
  resolveSeedSpec(request: {
    readonly platform: "ios" | "android";
    readonly model: string;
    readonly osVersion?: string;
    readonly imageTag?: string;
  }): Promise<VirtualSpec>;
  /** why: the oldest iOS version `component install` supplies, which the iOS driver holds (`drivers/ios/backends/simctl/runtime-versions.ts`) and the worker composition hands in. */
  readonly iosDownloadFloor: string;
  /** why: the oldest runtime the model's own range reaches, for a refusal of a range below the download floor; `undefined` when the driver does not know. */
  oldestRuntime(platform: "ios" | "android", model: string): Promise<string | undefined>;
}

export class SeedHandlers {
  constructor(private readonly options: DispatcherOptions) {}

  readonly seedMake: Handler<"seed.make"> = async (input, session) => {
    const { seeds } = this.options;
    if (seeds === undefined) throw new DispatchError("INTERNAL", "Seeds are unavailable");
    const spec = await seeds
      .resolveSeedSpec({
        model: input.model,
        platform: input.platform,
        ...(input.osVersion === undefined ? {} : { osVersion: input.osVersion }),
        ...(input.imageTag === undefined ? {} : { imageTag: input.imageTag }),
      })
      .catch(async (error: unknown) => {
        if (!(error instanceof RuntimeMissingError)) throw error;
        throw runtimeMissing(
          error,
          input,
          this.options.config.downloads.policy === "never",
          seeds.iosDownloadFloor,
          await this.#oldestRuntimeFor(error, input),
        );
      });
    const kind: SeedKind = {
      model: spec.model,
      osVersion: spec.osVersion,
      platform: spec.platform,
      ...(spec.imageTag === undefined ? {} : { imageTag: spec.imageTag }),
    };
    try {
      const result = await seeds.settler.settle(spec, {
        onProgress: (progress) => {
          if (progress.stage !== "settling") {
            session.onSeedProgress?.(kind, progress);
            return;
          }
          const named =
            progress.imageTag === undefined ? kind : { ...kind, imageTag: progress.imageTag };
          session.onSeedProgress?.(named, { stage: "settling" });
        },
      });
      return { ...kind, ...result };
    } catch (error: unknown) {
      if (error instanceof SeedSettleFailedError) {
        throw new DispatchError("SEED_SETTLE_FAILED", error.message, {
          model: error.model,
          platform: error.platform,
          reason: error.reason,
        });
      }
      throw error;
    }
  };

  // why: only a range's advice reads it, and the refusal already has its answer, so a driver read that fails here must not replace it.
  async #oldestRuntimeFor(
    error: RuntimeMissingError,
    request: { readonly model: string; readonly osVersion?: string | undefined },
  ): Promise<string | undefined> {
    if (error.platform !== "ios" || request.osVersion === undefined) return undefined;
    const parsed = parseOsConstraint(request.osVersion);
    if (!parsed.ok || parsed.constraint.kind !== "range") return undefined;
    return this.options.seeds?.oldestRuntime("ios", request.model).catch(() => undefined);
  }
}

/**
 * why: `seed.make` never downloads, so the lease's "pass --allow-download" is no advice here; it names the command that installs the runtime (ADR 0090 §4), or, on a worker whose downloads policy is `never`, which refuses that command, says downloads are disabled.
 * A refusal no download could fix (an Android default, an image tag, an exact version below iOS 16) keeps the lease's own words, because no command would fix it; a range wholly below iOS 16.0 that a runtime of the model's own range fills adds that Xcode installs it.
 */
export function runtimeMissing(
  error: RuntimeMissingError,
  request: { readonly model: string; readonly osVersion?: string | undefined },
  downloadsDisabled: boolean,
  iosDownloadFloor: string,
  oldestRuntime: string | undefined,
): DispatchError {
  const asked = askedVersion(request.osVersion, iosDownloadFloor, oldestRuntime);
  return new DispatchError(
    "RUNTIME_MISSING",
    refusalMessage(error, asked, request, downloadsDisabled, iosDownloadFloor),
    {
      downloadable: error.downloadable,
      osVersion: error.osVersion,
      platform: error.platform,
    },
  );
}

type AskedVersion =
  | { readonly kind: "exact"; readonly version: string }
  | { readonly kind: "range"; readonly belowFloor: boolean }
  | { readonly kind: "none" };

function askedVersion(
  osVersion: string | undefined,
  iosDownloadFloor: string,
  oldestRuntime: string | undefined,
): AskedVersion {
  if (osVersion === undefined) return { kind: "none" };
  const parsed = parseOsConstraint(osVersion);
  if (!parsed.ok) return { kind: "none" };
  const { constraint } = parsed;
  return constraint.kind === "exact"
    ? { kind: "exact", version: constraint.version }
    : {
        kind: "range",
        belowFloor: constraint.bounds.some(
          (bound) =>
            bound.before !== undefined &&
            compareVersions(bound.before.join("."), iosDownloadFloor) <= 0 &&
            // why: Xcode can fix the range only when a runtime the model itself pairs with lies under it; iPhone 14 starts at 16.0 and iPhone 17 at 26.0.
            oldestRuntime !== undefined &&
            compareVersions(oldestRuntime, bound.before.join(".")) < 0,
        ),
      };
}

function refusalMessage(
  error: RuntimeMissingError,
  asked: AskedVersion,
  request: { readonly model: string; readonly osVersion?: string | undefined },
  downloadsDisabled: boolean,
  iosDownloadFloor: string,
): string {
  if (error.platform === "ios" && asked.kind === "range" && asked.belowFloor) {
    return `${error.message}: iOS ${iosDownloadFloor} is the oldest runtime Simlock can install; install one from Xcode`;
  }
  const fix = installFix(error, asked, request);
  if (fix === undefined) {
    // why: a range names no install under any policy, but under `never` the reason it cannot be supplied is the policy.
    return downloadsDisabled && asked.kind === "range"
      ? `${error.message} ${RuntimeMissingError.DOWNLOADS_DISABLED}`
      : error.message;
  }
  return downloadsDisabled
    ? `${fix.missing} ${RuntimeMissingError.DOWNLOADS_DISABLED}`
    : `${fix.missing}; ${fix.advice}`;
}

/** why: what is missing and the one command that installs it, or none when no install command would fix the refusal. */
function installFix(
  error: RuntimeMissingError,
  asked: AskedVersion,
  request: { readonly model: string; readonly osVersion?: string | undefined },
): { readonly missing: string; readonly advice: string } | undefined {
  const name = error.platform === "ios" ? "iOS" : "Android";
  const install = `simlock component install ${error.platform}`;
  if (asked.kind === "exact" && error.downloadable) {
    return {
      missing: `${name} ${asked.version} is not installed`,
      advice: `install it with ${install} ${asked.version}`,
    };
  }
  return error.component === undefined
    ? undefined
    : {
        missing: `no installed ${name} runtime fits ${request.osVersion ?? request.model}`,
        advice: `install one with ${install} ${error.component}`,
      };
}
