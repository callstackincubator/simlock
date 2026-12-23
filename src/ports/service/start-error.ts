import { daemonCommand } from "./daemon-command.js";
import type { DaemonExit } from "./daemon-launcher.js";
import type { DaemonRole } from "./paths.js";

export function startErrorFrom(exit: DaemonExit, output: string, role: DaemonRole): string {
  return (
    loggedStartError(output) ??
    `The daemon exited with code ${String(exit.code ?? exit.signal)} while starting; see \`${daemonCommand(role, "logs")}\``
  );
}

/** why: a start through a service manager reports no exit, so its log alone may hold the reason. */
export function loggedStartError(output: string): string | undefined {
  const lines = output.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const message = fatalMessage(lines[index] ?? "");
    if (message !== undefined) return `The daemon could not start: ${message}`;
  }
  return undefined;
}

function fatalMessage(line: string): string | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof record !== "object" || record === null) return undefined;
  const { message, fields } = record as { message?: unknown; fields?: unknown };
  if (message !== "Daemon failed to start") return undefined;
  if (typeof fields !== "object" || fields === null) return undefined;
  const detail = (fields as { message?: unknown }).message;
  return typeof detail === "string" ? detail : undefined;
}
