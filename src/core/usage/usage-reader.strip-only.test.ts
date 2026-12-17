import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { HOUR, removeUsageRigs, requested, T0, usageRig } from "../../history/testing.js";
import { createUsageReader } from "./index.js";

// why: Node 26 dropped the transform flag; the stand-in refuses it as Node 26 does and starts a real thread otherwise, so the claim holds on the Node CI runs.
vi.mock("node:worker_threads", async () => {
  const real = await vi.importActual<typeof import("node:worker_threads")>("node:worker_threads");
  class StripOnlyWorker extends real.Worker {
    constructor(url: URL, options?: import("node:worker_threads").WorkerOptions) {
      const refused = (options?.execArgv ?? []).filter(
        (flag) => flag === "--experimental-transform-types",
      );
      if (refused.length > 0) {
        throw Object.assign(
          new TypeError(`Initiated Worker with invalid execArgv flags: ${refused.join(", ")}`),
          { code: "ERR_WORKER_INVALID_EXEC_ARGV" },
        );
      }
      super(url, options);
    }
  }
  return { ...real, Worker: StripOnlyWorker };
});

afterEach(async () => {
  await removeUsageRigs();
});

describe("usage reader: a Node that only strips types", () => {
  it("starts its read thread from source and answers figures on a Node that refuses --experimental-transform-types and strips types only, as Node 26 does", async () => {
    const rig = await usageRig();
    onTestFinished(() => rig.close());
    rig.emit("lease.requested", requested("R1"));
    const reader = createUsageReader(rig.deps());
    onTestFinished(() => reader.stop());

    await expect(reader.get({ from: T0, to: T0 + HOUR })).resolves.toMatchObject({
      kind: "figures",
      usage: { totals: { requests: 1 } },
    });
  });
});
