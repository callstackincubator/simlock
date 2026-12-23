// why: #2788: `daemon status` and `doctor` ask the one question, whether the macOS service runs
// an older Node than this command, so they cannot word or decide it twice.
import { isNewerVersion } from "../contract/grammar/index.js";
import type { ServiceDefinition, ServiceState } from "../ports/service/index.js";
import { escapeControl as esc } from "./escape.js";
import type { CliServiceAccess } from "./types.js";

/** why: a macOS service that starts at boot goes by a name of its own. */
export function nameOf(state: ServiceState, definition: ServiceDefinition): string {
  return ("name" in state ? state.name : undefined) ?? definition.name;
}

export interface OutdatedNode {
  readonly service: string;
  readonly command: string;
}

function majorOf(version: string): string {
  return version.split(".", 1)[0] ?? "";
}

/** why: a service on another major is a deliberate pin, so only a numerically older Node of the same major warns. */
function compareNodes(service: string, command: string): OutdatedNode | undefined {
  if (majorOf(service) !== majorOf(command)) return undefined;
  return isNewerVersion(command, service) ? { service, command } : undefined;
}

export interface ServiceNode {
  readonly version: string;
  readonly outdated: OutdatedNode | undefined;
}

/** why: a service whose Node cannot be read is no finding; the caller still prints everything else. */
export async function serviceNode(
  access: CliServiceAccess,
  definition: ServiceDefinition,
): Promise<ServiceNode | undefined> {
  if (access.manager === undefined) return undefined;
  const version = await access.manager.nodeVersion(definition);
  if (version === undefined) return undefined;
  return { version, outdated: compareNodes(version, access.nodeVersion ?? process.versions.node) };
}

export function nodeWarningLine(
  name: string,
  outdated: OutdatedNode,
  installCommand: string,
): string {
  return `Warning: service ${esc(name)} runs Node ${esc(outdated.service)}, this command runs ${esc(outdated.command)}. Run ${installCommand} to move it to this Node.`;
}
