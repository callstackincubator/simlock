import type { Config } from "../core/config/index.js";
import type { UpdateHold } from "../leasing/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { NpmCli } from "../ports/service/index.js";
import type { UpdateCoordinator } from "./update-coordinator.js";

export type AutoPolicy = "latest" | "patch";

export type AutoPick =
  | { readonly ok: true; readonly to: string | null }
  | { readonly ok: false; readonly message: string };

export async function pickAutoUpdate(
  _policy: AutoPolicy,
  _running: string,
  _minAgeMs: number,
  _now: number,
  _npm: NpmCli,
  _signal?: AbortSignal,
): Promise<AutoPick> {
  return { ok: true, to: null };
}

export interface AutoUpdateOptions {
  readonly clock: Clock;
  readonly update: Config["update"];
  readonly pick: () => AutoPick | null;
  readonly leasing: Pick<UpdateHold, "holdForUpdateIfIdle" | "releaseUpdateHold">;
  readonly coordinator: Pick<UpdateCoordinator, "startAutomatic">;
}

export interface AutoUpdate {
  dispose(): void;
}

export function startAutoUpdate(_options: AutoUpdateOptions): AutoUpdate {
  return { dispose: () => undefined };
}
