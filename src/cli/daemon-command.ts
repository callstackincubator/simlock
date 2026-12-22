import type { DaemonHome } from "../ports/service/index.js";

/** why: advice about the daemon of one role names that daemon on a machine that runs both, whatever flag the command had. */
export function daemonCommand(role: DaemonHome["role"], command: "install" | "status"): string {
  return role === "gateway" ? `simlock --gateway daemon ${command}` : `simlock daemon ${command}`;
}
