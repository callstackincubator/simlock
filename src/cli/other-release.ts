// why: what `setup` and `component list --available` say of a worker or gateway of another release. Such a daemon refuses every question, `daemon restart` included, and never changes by itself, so waiting and trying again does not help.
import type { AnySimlockError } from "../contract/errors/index.js";
import { ServiceFailedError, ServiceLostError } from "../ports/service/index.js";
import { serviceAccess } from "./daemon-service.js";
import { followUp } from "./follow-up.js";
import type { CommandContext } from "./tree.js";

export class OtherReleaseError extends ServiceFailedError {}

export const SETUP_AGAIN = "and run setup again";
const UPDATE_THIS_COPY = "Update this copy with npm i -g simlock";

/** why: after a Node change the service may still start the copy of Simlock that the old Node had, and every start brings that one back. */
async function serviceStartsAnotherCopy({ environment }: CommandContext): Promise<boolean> {
  // why: `component list --available` also runs where no service can be, or for a copy that cannot be one.
  if (environment.service?.manager === undefined) return false;
  const { definition, manager } = serviceAccess(environment, "setup");
  const here = await definition().catch(() => undefined);
  if (here === undefined) return false;
  const saved = await manager.saved(here).catch(() => undefined);
  return saved !== undefined && saved.args[0] !== here.args[0];
}

/** why: the daemon home is this machine's, and says nothing of a daemon reached by its URL. */
function nameOf({ environment }: CommandContext): "worker" | "gateway" {
  return environment.remote === undefined ? environment.daemonHome.role : "worker";
}

/** why: a stop is the one request that a worker of any release takes, and `daemon install` stops it the same way. */
export async function restartByHand(context: CommandContext, again = SETUP_AGAIN): Promise<string> {
  if (context.environment.remote !== undefined) {
    return `Update Simlock on that machine with npm i -g simlock, restart its worker, ${again}`;
  }
  const name = nameOf(context);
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

async function adviceFor(
  context: CommandContext,
  { details }: Refusal,
  again: string,
): Promise<string> {
  // why: the details come from the other release as they are, and may lack a range.
  const { client, daemon } = (details ?? {}) as Partial<Refusal["details"]>;
  const name = nameOf(context);
  // why: a restart would put this older copy in place of a newer daemon.
  if (client !== undefined && daemon !== undefined && daemon.min > client.max) {
    return `The ${name} that runs is a newer release than this copy of Simlock. ${UPDATE_THIS_COPY}, ${again}`;
  }
  const restart = await restartByHand(context, again);
  return client !== undefined && daemon !== undefined && daemon.max < client.min
    ? `The ${name} that runs is an older release of Simlock. ${restart}`
    : `The ${name} that runs is another release of Simlock, and does not say which. ${UPDATE_THIS_COPY} first. ${restart}`;
}

export async function asOtherRelease(
  context: CommandContext,
  error: unknown,
  again = SETUP_AGAIN,
): Promise<OtherReleaseError | undefined> {
  if (error instanceof OtherReleaseError) return error;
  const { isSimlockError } = await import("../contract/errors/index.js");
  const refusal = firstCause(error);
  if (!isSimlockError(refusal) || refusal.code !== "PROTOCOL_VERSION_UNSUPPORTED") return undefined;
  return new OtherReleaseError(await adviceFor(context, refusal, again), { cause: error });
}

/** why: a worker of another release refuses the list of versions for good, so the caller hears which side to update, under the refusal's own code. */
export async function asOtherReleaseOfWorker(
  context: CommandContext,
  error: unknown,
  again: string,
): Promise<unknown> {
  const { isSimlockError, SimlockError } = await import("../contract/errors/index.js");
  if (!isSimlockError(error)) return error;
  const message =
    error.code === "UNKNOWN_REQUEST"
      ? `The worker that runs is an older release of Simlock. ${await restartByHand(context, again)}`
      : (await asOtherRelease(context, error, again))?.message;
  return message === undefined
    ? error
    : new SimlockError(error.code, error.kind, message, error.details);
}
