import type { MissingPrerequisite } from "../../../driver-api/index.js";
import type { ProcessRunner } from "../../../ports/process/index.js";

export interface RedroidPrerequisitesOptions {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly docker: { readonly context?: string | undefined; readonly host?: string | undefined };
  readonly hostPlatform: NodeJS.Platform;
  readonly processRunner: ProcessRunner;
}

export async function missingRedroidPrerequisites(
  _options: RedroidPrerequisitesOptions,
): Promise<readonly MissingPrerequisite[]> {
  return [];
}
