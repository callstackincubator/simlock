import { describe, expect, it } from "vitest";

import { buildFleet } from "./test-fleet.js";
import { addWorker, memoryFile, rolloutOver } from "./test-fleet-rollout.js";

const INSTALL = "0123456789abcdef";

function hostOf(install: string | undefined) {
  return { os: "macOS", osVersion: "15.0", arch: "arm64", tools: [], install };
}

describe("a gateway and the worker of its install (ADR 0125 §10)", () => {
  it("holds the worker on its install until idle, then launches once for both, never counting that worker", async () => {
    const fleet = buildFleet();
    addWorker(fleet, "wrk_a", "0.11.0");
    fleet.workers.refresh("wrk_a", { host: hostOf(INSTALL) });
    const launches: Array<{ to: string; withWorker: boolean | undefined }> = [];
    const rollout = rolloutOver(fleet, 1, memoryFile(), undefined, {
      version: "0.11.0",
      install: INSTALL,
      step: () => ({ ok: true, to: "0.12.0" }),
      update: {
        ready: () => true,
        requireInstall: async () => {},
        start: async (to, options) => {
          launches.push({ to, withWorker: options?.withWorker });
          return new Promise<boolean>(() => {});
        },
      },
    });

    await rollout.tick();
    await rollout.tick();

    expect(launches).toEqual([{ to: "0.12.0", withWorker: true }]);
  });
});
