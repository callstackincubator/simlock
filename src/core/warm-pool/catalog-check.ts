import type { Clock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import { type DeviceMode, type Platform, type VirtualSpec } from "../../driver-api/index.js";
import { specMode } from "../domain/index.js";
import type { DriverCatalog, PlatformCatalog } from "../driver-catalog.js";
import { stableError } from "../../shared/stable-error/index.js";
import { untaggedRuntimes } from "../../contract/catalog/index.js";
import type { LearnedKind } from "./learned.js";

/** why: the longest the pool waits for a catalog read, whatever bound the driver's own read has. */
const CATALOG_READ_LIMIT_MS = 30_000;

interface CatalogCheckOptions {
  readonly baselines: {
    current(name: string): { readonly mode: DeviceMode; readonly staleReason?: string } | undefined;
  };
  readonly catalog: Pick<DriverCatalog, "listCatalog">;
  readonly clock: Clock;
  readonly hasDriver: (platform: Platform) => boolean;
  readonly logger: Logger;
  /** why: the iOS modes the worker serves now (ADR 0082 §2, ADR 0133 §4); a learned kind is planned from its stored spec and never resolved, so this is where its mode is checked. Absent means both. */
  readonly servedModes?: (() => readonly DeviceMode[]) | undefined;
  /** why: a read lists a platform that had no answer, so the kinds waiting on it can be planned now, not at the next tick. A failed or timed out read does not call it: its retry would loop. */
  readonly onAnswer: () => void;
}

/**
 * why: reads each platform's catalog beside a pass, never blocking it, and says which learned kinds
 * the last answers no longer list. A read that throws or runs past the limit leaves its platform
 * with no answer, so none of its kinds is judged on it: they are kept, and planned for nothing
 * (`unanswered`) until a read lists the platform, which asks for a pass at once (ADR 0038 §4, §5).
 */
export class CatalogCheck {
  readonly #answers = new Map<string, PlatformCatalog>();
  readonly #pending = new Set<string>();

  constructor(private readonly options: CatalogCheckOptions) {}

  /** why: starts a read for each platform of `kinds`, and for each backend a kind judged on its own backend's entry names, that has none pending. */
  start(kinds: readonly LearnedKind[]): void {
    for (const { spec } of kinds) {
      if (!this.options.hasDriver(spec.platform)) continue;
      this.#read(spec.platform, undefined);
      if (judgedOnBackend(spec)) this.#read(spec.platform, spec.backend);
    }
  }

  /** why: the kinds whose platform has no driver, or that the latest answer for it does not list. */
  gone(kinds: readonly LearnedKind[]): LearnedKind[] {
    return kinds.filter((kind) => {
      const { baseline, platform } = kind.spec;
      if (baseline !== undefined) {
        const current = this.options.baselines.current(baseline.name);
        if (current === undefined || current.staleReason !== undefined) return true;
      }
      if (!this.options.hasDriver(platform)) return true;
      if (this.modeNotServed(kind)) return true;
      const answer =
        (judgedOnBackend(kind.spec)
          ? this.#answers.get(answerKey(platform, kind.spec.backend))
          : undefined) ?? this.#answers.get(answerKey(platform, undefined));
      return answer !== undefined && !lists(answer, kind.spec);
    });
  }

  /** why: whether the kind's mode (a baseline kind's from its baseline's current spec) is an iOS mode the worker does not serve. */
  modeNotServed(kind: LearnedKind): boolean {
    const { servedModes } = this.options;
    const { baseline, platform } = kind.spec;
    if (servedModes === undefined || platform !== "ios") return false;
    const mode =
      baseline === undefined
        ? specMode(kind.spec)
        : this.options.baselines.current(baseline.name)?.mode;
    return mode !== undefined && !servedModes().includes(mode);
  }

  /** why: the kinds whose platform has a driver and no answer yet: a read pending, failed or timed out. */
  unanswered(kinds: readonly LearnedKind[]): LearnedKind[] {
    return kinds.filter(
      (kind) =>
        this.options.hasDriver(kind.spec.platform) &&
        !this.#answers.has(answerKey(kind.spec.platform, undefined)),
    );
  }

  #read(platform: Platform, backend: string | undefined): void {
    const { catalog, clock, logger } = this.options;
    const key = answerKey(platform, backend);
    if (this.#pending.has(key)) return;
    this.#pending.add(key);
    let abandoned = false;
    const timer = clock.setTimer(CATALOG_READ_LIMIT_MS, () => {
      abandoned = true;
      this.#pending.delete(key);
      this.#answers.delete(key);
      logger.warn("a warm pool catalog read took too long", { platform });
    });
    const finish = (): boolean => {
      if (abandoned) return false;
      clock.cancel(timer);
      this.#pending.delete(key);
      return true;
    };
    catalog.listCatalog(platform, backend === undefined ? undefined : { backend }).then(
      (entries) => {
        if (!finish()) return;
        const entry = entries.find((candidate) => candidate.platform === platform);
        if (entry === undefined) this.#answers.delete(key);
        else {
          const first = !this.#answers.has(key);
          this.#answers.set(key, entry);
          if (first && backend === undefined) this.options.onAnswer();
        }
      },
      (error: unknown) => {
        if (!finish()) return;
        this.#answers.delete(key);
        logger.warn("a warm pool catalog read failed", { platform, error: stableError(error) });
      },
    );
  }
}

function answerKey(platform: Platform, backend: string | undefined): string {
  return backend === undefined ? platform : `${platform}/${backend}`;
}

/** why: ADR 0118: a kind with no tag and no baseline that names its backend is judged on that backend's own entry, since the platform's merged one leaves a level out of its tag-only list when another backend serves it untagged. */
function judgedOnBackend(spec: VirtualSpec): spec is VirtualSpec & { readonly backend: string } {
  return spec.backend !== undefined && spec.imageTag === undefined && spec.baseline === undefined;
}

function lists(catalog: PlatformCatalog, spec: VirtualSpec): boolean {
  if (!catalog.models.includes(spec.model)) return false;
  if (!(catalog.modelRuntimes[spec.model] ?? []).includes(spec.osVersion)) return false;
  if (spec.imageTag === undefined) {
    return (
      spec.baseline !== undefined || untaggedRuntimes(catalog, spec.model).includes(spec.osVersion)
    );
  }
  return (catalog.images ?? []).some(
    (image) => image.runtime === spec.osVersion && image.tag === spec.imageTag,
  );
}
