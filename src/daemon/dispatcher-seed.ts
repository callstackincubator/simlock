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
      .catch((error: unknown) => {
        if (!(error instanceof RuntimeMissingError)) throw error;
        throw runtimeMissing(error, input, this.options.config.downloads.policy === "never");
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
}

/** why: the oldest iOS runtime `component install` supplies; the driver holds the floor (`drivers/ios/runtime-versions.ts`) and a daemon module may not import it. */
const IOS_DOWNLOAD_FLOOR = "16.0";

const DOWNLOADS_DISABLED = '(downloads are disabled by configuration: downloads.policy is "never")';

/**
 * why: `seed.make` never downloads, so the lease's "pass --allow-download" is no advice here; it names the command that installs the runtime (ADR 0090 §4), or, on a worker whose downloads policy is `never`, which refuses that command, says downloads are disabled.
 * A refusal no download could fix (a range, an Android default, an image tag, an exact version below iOS 16) keeps the lease's own words, because no command would fix it; a range wholly below iOS 16.0 adds that Xcode installs it.
 */
function runtimeMissing(
  error: RuntimeMissingError,
  request: { readonly model: string; readonly osVersion?: string | undefined },
  downloadsDisabled: boolean,
): DispatchError {
  const asked = askedVersion(request.osVersion);
  return new DispatchError(
    "RUNTIME_MISSING",
    refusalMessage(error, asked, request, downloadsDisabled),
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

function askedVersion(osVersion: string | undefined): AskedVersion {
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
            compareVersions(bound.before.join("."), IOS_DOWNLOAD_FLOOR) <= 0,
        ),
      };
}

function refusalMessage(
  error: RuntimeMissingError,
  asked: AskedVersion,
  request: { readonly model: string; readonly osVersion?: string | undefined },
  downloadsDisabled: boolean,
): string {
  const name = error.platform === "ios" ? "iOS" : "Android";
  if (error.platform === "ios" && asked.kind === "range" && asked.belowFloor) {
    return `${error.message}: iOS ${IOS_DOWNLOAD_FLOOR} is the oldest runtime Simlock can install; install one from Xcode`;
  }
  if (asked.kind === "exact" && error.downloadable) {
    const missing = `${name} ${asked.version} is not installed`;
    return downloadsDisabled
      ? `${missing} ${DOWNLOADS_DISABLED}`
      : `${missing}; install it with simlock component install ${error.platform} ${asked.version}`;
  }
  if (error.component !== undefined) {
    const missing = `no installed ${name} runtime fits ${request.osVersion ?? request.model}`;
    return downloadsDisabled
      ? `${missing} ${DOWNLOADS_DISABLED}`
      : `${missing}; install one with simlock component install ${error.platform} ${error.component}`;
  }
  return error.message;
}
