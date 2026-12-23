// why: what `setup` says of a worker or gateway of another release. Such a daemon refuses every question, `daemon restart` included, and never changes by itself, so waiting and trying again does not help.
import type { AnySimlockError } from "../contract/errors/index.js";
import { ServiceFailedError, ServiceLostError } from "../ports/service/index.js";
import { serviceAccess } from "./daemon-service.js";
import { followUp } from "./follow-up.js";
import type { CommandContext } from "./tree.js";

export class OtherReleaseError extends ServiceFailedError {}

const UPDATE_THIS_COPY = "Update this copy with npm i -g simlock";

/** why: after a Node change the service may still start the copy of Simlock that the old Node had, and every start brings that one back. */
async function serviceStartsAnotherCopy({ environment }: CommandContext): Promise<boolean> {
  const { definition, manager } = serviceAccess(environment, "setup");
  const here = await definition();
  const saved = await manager.saved(here).catch(() => undefined);
  return saved !== undefined && saved.args[0] !== here.args[0];
}

/** why: a stop is the one request that a worker of any release takes, and `daemon install` stops it the same way. */
export async function restartByHand(context: CommandContext): Promise<string> {
  const name = context.environment.daemonHome.role;
  const again = "and run setup again";
  return (await serviceStartsAnotherCopy(context))
    ? `Its service starts another copy of Simlock. When nobody uses the ${name}, run ${followUp(context, "daemon install")}, ${again}`
    : `When nobody uses it, run ${followUp(context, "daemon stop")}, then ${followUp(context, "daemon start")}, ${again}`;
}

/** why: a change of the service that was undone wraps what the worker answered. One that was not undone says what is left, which matters more. */
function firstCause(error: unknown): unknown {
  let first = error;
  while (
    first instanceof ServiceFailedError &&
    !(first instanceof ServiceLostError) &&
    first.cause !== undefined
  ) {
    first = first.cause;
  }
  return first;
}

type Refusal = Extract<AnySimlockError, { readonly code: "PROTOCOL_VERSION_UNSUPPORTED" }>;

async function adviceFor(context: CommandContext, { details }: Refusal): Promise<string> {
  // why: the details come from the other release as they are, and may lack a range.
  const { client, daemon } = details as Partial<Refusal["details"]>;
  const name = context.environment.daemonHome.role;
  // why: a restart would put this older copy in place of a newer daemon.
  if (client !== undefined && daemon !== undefined && daemon.min > client.max) {
    return `The ${name} that runs is a newer release than this copy of Simlock. ${UPDATE_THIS_COPY}, and run setup again`;
  }
  const restart = await restartByHand(context);
  return client !== undefined && daemon !== undefined && daemon.max < client.min
    ? `The ${name} that runs is an older release of Simlock. ${restart}`
    : `The ${name} that runs is another release of Simlock, and does not say which. ${UPDATE_THIS_COPY} first. ${restart}`;
}

export async function asOtherRelease(
  context: CommandContext,
  error: unknown,
): Promise<OtherReleaseError | undefined> {
  if (error instanceof OtherReleaseError) return error;
  const { isSimlockError } = await import("../contract/errors/index.js");
  const refusal = firstCause(error);
  if (!isSimlockError(refusal) || refusal.code !== "PROTOCOL_VERSION_UNSUPPORTED") return undefined;
  return new OtherReleaseError(await adviceFor(context, refusal), { cause: error });
}
