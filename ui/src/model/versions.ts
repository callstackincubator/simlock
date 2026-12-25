import { isNewerVersion } from "../../../src/contract/grammar/index";
import type { WorkerView } from "./workers";

// why: the facts of a worker's update that every surface reads the same way: the version it runs,
// the latest the gateway knows, the update in flight and how many devices hold a lease.
export interface UpdateFacts {
  readonly version?: string;
  readonly latestVersion: string | null;
  readonly update: Exclude<WorkerView["update"], undefined>;
  readonly leased: number;
  // why: the skip that explains why a worker still runs an older release, as the worker last reported it.
  readonly skip?: string;
}

export function updateFactsFrom(
  worker: Pick<WorkerView, "autoUpdate" | "latestVersion" | "update" | "version">,
  leased: number,
): UpdateFacts {
  const skip = worker.autoUpdate?.lastSkip?.message;
  return {
    latestVersion: worker.latestVersion ?? null,
    leased,
    update: worker.update ?? null,
    ...(skip === undefined ? {} : { skip }),
    ...(worker.version === undefined ? {} : { version: worker.version }),
  };
}

export function updateFactsOf(worker: WorkerView): UpdateFacts {
  return updateFactsFrom(
    worker,
    (worker.devices ?? []).filter((device) => device.state === "leased").length,
  );
}

// why: the "newer" rule is the contract's (`isNewerVersion`); the console never compares itself.
export function isBehind(facts: UpdateFacts): boolean {
  return (
    facts.version !== undefined &&
    facts.latestVersion !== null &&
    isNewerVersion(facts.latestVersion, facts.version)
  );
}

export function versionLine(facts: UpdateFacts): string | undefined {
  if (facts.version === undefined) return undefined;
  const base = `simlock ${facts.version}`;
  if (!isBehind(facts)) return base;
  const available = `${base} · ${facts.latestVersion} available`;
  return facts.skip === undefined ? available : `${available} · skipped: ${facts.skip}`;
}
