import type { OldTree } from "./old-build.js";

export interface OldWorker {
  readonly socketPath: string;
  stop(): Promise<void>;
}

export interface OldWorkerOptions {
  readonly label: string;
  readonly token: string;
  readonly url: string;
  readonly models: readonly string[];
}

export async function startOldWorker(
  _tree: OldTree,
  _options: OldWorkerOptions,
): Promise<OldWorker> {
  return { socketPath: "", stop: async () => {} };
}
