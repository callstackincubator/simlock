import { LAST_RELEASE, type LastRelease } from "../../src/contract/protocol/index.js";

export type WindowPlan =
  | { readonly open: false; readonly reason: string }
  | { readonly open: true; readonly ref: string };

/**
 * why: `FLEET_WINDOW_REF` runs the open path against any ref in place of the record (a maintainer's
 * local run); otherwise the record decides, and an open one names the tag of its oldest worker.
 */
export function windowPlan(
  env: NodeJS.ProcessEnv = process.env,
  record: LastRelease = LAST_RELEASE,
): WindowPlan {
  const forced = env.FLEET_WINDOW_REF;
  if (forced !== undefined && forced !== "") return { open: true, ref: forced };
  if ("closed" in record) return { open: false, reason: record.closed };
  return { open: true, ref: `v${record.oldest}` };
}
