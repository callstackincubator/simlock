import type { UpdateStatus } from "../contract/index.js";
import { DispatchError } from "./dispatch.js";

/** why: what `update.status` and its three changes read and write; the daemon builds one per role, and each dispatcher only delegates (ADR 0125 §11, I9). */
export interface UpdateControl {
  status(): UpdateStatus;
  pause(): Promise<void>;
  resume(): Promise<void>;
  now(): Promise<void>;
}

/** why: I9: a joined worker's updates are its gateway's; `resume` alone works with `update.auto` off, so a halt or a failed release can always be cleared. */
function refuseUpdateCall(call: "pause" | "resume" | "now", status: UpdateStatus): void {
  const { autoUpdate } = status;
  if (autoUpdate.managedBy !== null) {
    throw new DispatchError("BAD_REQUEST", "this worker's updates are managed by its gateway");
  }
  if (call !== "resume" && autoUpdate.policy === "off") {
    throw new DispatchError("BAD_REQUEST", "automatic updates are off (update.auto)");
  }
  if (call === "now" && autoUpdate.halted !== null) {
    throw new DispatchError(
      "BAD_REQUEST",
      "the rollout is halted: run simlock update resume first",
    );
  }
}

/** why: `pause`, `resume` and `now` answer what `status` answers after the change (I9). */
export async function runUpdateCall(
  control: UpdateControl,
  call: "pause" | "resume" | "now",
): Promise<UpdateStatus> {
  refuseUpdateCall(call, control.status());
  await control[call]();
  return control.status();
}
