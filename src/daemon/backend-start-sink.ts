import type { Platform } from "../driver-api/index.js";

export interface BackendStartSink {
  start(platform: Platform, backend: string): void;
  bind(resume: (platform: Platform, backend: string) => void): void;
}

export function createBackendStartSink(): BackendStartSink {
  return {
    bind: () => undefined,
    start: () => undefined,
  };
}
