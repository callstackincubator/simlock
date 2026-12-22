import type { TargetKind, TargetShort } from "./policy.js";

export interface WarmTargetFigures extends TargetKind {
  readonly origin: "configured" | "learned";
  readonly imageTag?: string;
  readonly baseline?: string;
  readonly count: number;
  readonly ready: number;
  readonly booting: number;
  readonly short?: TargetShort;
  /** why: the driver's own reason when no install meets the target, so the doctor names none. */
  readonly unmeetable?: string;
}

export interface WarmPoolFigures {
  readonly enabled: boolean;
  readonly reserveRunning: { readonly ios: number; readonly android: number };
  readonly targets: readonly WarmTargetFigures[];
}
