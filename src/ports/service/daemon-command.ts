import type { DaemonRole } from "./paths.js";

/** why: advice about the daemon of one role names that daemon on a machine that runs both, whatever flag the command had. */
export function daemonCommand(
  role: DaemonRole,
  command: "install" | "logs" | "start" | "status" | "uninstall",
): string {
  return role === "gateway" ? `simlock --gateway daemon ${command}` : `simlock daemon ${command}`;
}
