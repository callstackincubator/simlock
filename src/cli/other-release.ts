// why: what `setup` says of a worker of another release. Such a worker refuses every question, `daemon restart` included, and never changes by itself, so waiting and trying again does not help.
import { ServiceFailedError } from "../ports/service/index.js";
import { followUp } from "./follow-up.js";
import type { CommandContext } from "./tree.js";

export class OtherReleaseError extends ServiceFailedError {}

/** why: a stop is the one request that a worker of any release takes. */
export function restartByHand(context: CommandContext): string {
  return `When nobody uses it, run ${followUp(context, "daemon stop")}, then ${followUp(context, "daemon start")}, and run setup again`;
}

export async function asOtherRelease(
  context: CommandContext,
  error: unknown,
): Promise<OtherReleaseError | undefined> {
  const { isSimlockError } = await import("../contract/errors/index.js");
  if (!isSimlockError(error) || error.code !== "PROTOCOL_VERSION_UNSUPPORTED") return undefined;
  const { client, daemon } = error.details;
  // why: a restart would put this older copy in place of the newer worker.
  const message =
    daemon.min > client.max
      ? "The worker that runs is a newer release than this copy of Simlock. Update this copy with npm i -g simlock, and run setup again"
      : `The worker that runs is an older release of Simlock. ${restartByHand(context)}`;
  return new OtherReleaseError(message, { cause: error });
}
