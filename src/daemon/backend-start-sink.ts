import type { Platform } from "../driver-api/index.js";

type Resume = (platform: Platform, backend: string) => void;

/** why: a backend can start before `core.connect` has handed core its ports, so a start waits for the resume and runs once it is bound (ADR 0102 §4). */
export interface BackendStartSink {
  start(platform: Platform, backend: string): void;
  bind(resume: Resume): void;
}

export function createBackendStartSink(): BackendStartSink {
  let resume: Resume | undefined;
  let queued: (readonly [Platform, string])[] = [];
  return {
    bind: (bound) => {
      if (resume !== undefined) return;
      resume = bound;
      const waiting = queued;
      queued = [];
      for (const [platform, backend] of waiting) bound(platform, backend);
    },
    start: (platform, backend) => {
      if (resume === undefined) queued.push([platform, backend]);
      else resume(platform, backend);
    },
  };
}
