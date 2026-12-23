// why: a change of a service takes the old one away before the new one is known to work, so every
// change runs inside `restoring`: the service that was there comes back, whatever failed.
import { errorMessage, withoutFinalStop } from "../../shared/error-message/index.js";
import { daemonCommand } from "./daemon-command.js";
import type { ChangeOptions, ServiceDefinition, ServiceManager } from "./service-manager.js";

export class ServiceFailedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ServiceFailedError";
  }
}

/**
 * why: what a failed restore left of the service that was there: none, its file but no worker of
 * it, the new one in its place, or itself with the new one beside it.
 */
export type ServiceRemains = "gone" | "not-loaded" | "new" | "both";

export interface Remains {
  readonly remains: ServiceRemains;
  /** why: the new service of the other kind that is still there, and how to take it away. */
  readonly leftover?: string | undefined;
}

/** why: the service as it was before a change, its file and its saved values to the letter. */
export interface ServiceBackup {
  readonly kind: "none" | "login" | "boot";
  /** why: does nothing for what is still as it was, so a change that was refused at its start touches nothing. */
  restore(options?: ChangeOptions): Promise<void>;
  /** why: read after a restore that failed, so the message says what is there and not what was meant to be. */
  remains(): Promise<Remains>;
}

const LEFT: Readonly<Record<ServiceRemains, string>> = {
  gone: "The service that was here is gone: putting it back failed too",
  "not-loaded": "The service that was here is in place, but starting it failed too",
  new: "The service that was here is overwritten: putting the old one back failed too",
  both: "The service that was here is back, but taking the new one away failed too",
};

function adviceOf(
  { manager }: ServiceManager,
  { role }: ServiceDefinition,
  { kind }: ServiceBackup,
  { remains }: Remains,
): string {
  if (kind === "none") return `To take it away: ${daemonCommand(role, "uninstall")}`;
  // why: with no flag an install keeps the kind that is there, which may be the one that nobody chose.
  const flag = manager === "launchd" ? ` --at-${kind}` : "";
  const words = remains === "both" ? "Or, to keep only the old start" : "To install it again";
  return `${words}: ${daemonCommand(role, "install")}${flag}`;
}

/** why: the change failed and so did putting the service back, which no caller may report as "nothing changed". `cause` is what failed first. */
export class ServiceLostError extends ServiceFailedError {
  constructor(
    cause: unknown,
    readonly remains: ServiceRemains,
    words: readonly string[],
  ) {
    super([withoutFinalStop(errorMessage(cause)), ...words].join(". "), { cause });
  }
}

/** why: around the whole change, from the first write to the start of the worker, and never inside another one, so there is one backup and one restore. */
export async function restoring<T>(
  manager: ServiceManager,
  definition: ServiceDefinition,
  options: ChangeOptions | undefined,
  change: () => Promise<T>,
  /** why: a last refusal. Nothing is changed yet when it comes, so nothing is put back over what another command did since the backup. */
  check?: () => Promise<void>,
): Promise<T> {
  const before = await manager.backup(definition);
  await check?.();
  try {
    return await change();
  } catch (cause: unknown) {
    try {
      await before.restore(options);
    } catch (second: unknown) {
      // why: launchd may answer this no better than the restore, and the message must still come.
      const left = await before.remains().catch((): Remains => ({ remains: "not-loaded" }));
      const now =
        before.kind === "none"
          ? "The new service is still here: taking it away failed too"
          : LEFT[left.remains];
      throw new ServiceLostError(cause, left.remains, [
        `${now} (${withoutFinalStop(errorMessage(second))})`,
        ...(left.leftover === undefined ? [] : [left.leftover]),
        adviceOf(manager, definition, before, left),
      ]);
    }
    throw cause;
  }
}
