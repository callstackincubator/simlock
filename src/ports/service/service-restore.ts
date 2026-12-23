// why: a change of a service takes the old one away before the new one is known to work, so every
// change runs inside `restoring`: the service that was there comes back, whatever failed.
import { errorMessage, withoutFinalStop } from "../../shared/error-message/index.js";
import { daemonCommand } from "./daemon-command.js";
import type { SudoApproval, ServiceDefinition, ServiceManager } from "./service-manager.js";

export class ServiceFailedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ServiceFailedError";
  }
}

/** why: what a failed restore left: no service, one the manager holds the file of but has not loaded, or a new one that could not be taken away. */
export type ServiceRemains = "gone" | "not-loaded" | "new";

/** why: the change failed and so did putting the service back, which no caller may report as "nothing changed". `cause` is what failed first. */
export class ServiceLostError extends ServiceFailedError {
  constructor(
    cause: unknown,
    second: unknown,
    readonly remains: ServiceRemains,
    again: string,
  ) {
    const now = {
      gone: "The service that was here is gone: putting it back failed too",
      "not-loaded": "The service that was here is not loaded any more: putting it back failed too",
      new: "The new service is still here: taking it away failed too",
    }[remains];
    super(
      `${withoutFinalStop(errorMessage(cause))}. ${now} (${withoutFinalStop(errorMessage(second))}). To install it again: ${again}`,
      { cause },
    );
  }
}

/** why: the service as it was before a change, its file and its saved values to the letter. */
export interface ServiceBackup {
  readonly kind: "none" | "login" | "boot";
  /** why: does nothing for what is still as it was, so a change that was refused at its start touches nothing. */
  restore(approval?: SudoApproval): Promise<void>;
}

async function remainsOf(
  manager: ServiceManager,
  definition: ServiceDefinition,
  { kind }: ServiceBackup,
): Promise<ServiceRemains> {
  if (kind === "none") return "new";
  const now = await manager.state(definition).catch(() => undefined);
  return now?.state === "not-installed" ? "gone" : "not-loaded";
}

/** why: changes nest (a caller's holds the start of the daemon, the manager's the load), and an outer restore may still work where the inner one did not. */
export async function restoring<T>(
  manager: ServiceManager,
  definition: ServiceDefinition,
  approval: SudoApproval | undefined,
  change: () => Promise<T>,
): Promise<T> {
  const before = await manager.backup(definition);
  try {
    return await change();
  } catch (error: unknown) {
    const cause = error instanceof ServiceLostError ? error.cause : error;
    try {
      await before.restore(approval);
    } catch (second: unknown) {
      const again = `${daemonCommand(definition.role, "install")}${before.kind === "boot" ? " --at-boot" : ""}`;
      throw new ServiceLostError(
        cause,
        second,
        await remainsOf(manager, definition, before),
        again,
      );
    }
    throw cause;
  }
}
