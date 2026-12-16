import type { UpdateStatus } from "../contract/index.js";

/** why: what `update.status` and its three changes read and write; the daemon builds one per role, and each dispatcher only delegates (ADR 0125 §11, I9). */
export interface UpdateControl {
  status(): UpdateStatus;
  pause(): Promise<void>;
  resume(): Promise<void>;
  now(): Promise<void>;
}

/** why: `pause`, `resume` and `now` answer what `status` answers after the change (I9). */
export async function runUpdateCall(
  control: UpdateControl,
  call: "pause" | "resume" | "now",
): Promise<UpdateStatus> {
  await control[call]();
  return control.status();
}
