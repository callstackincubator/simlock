import { describe, expect, it } from "vitest";

import { findModelFailure, modelSeeds } from "../test-support/model.js";
import {
  describeLeaseOperation,
  generateLeaseOperation,
  runLeaseSequence,
} from "./test-lease-model.js";

describe("lease model", () => {
  it("keeps the queue's and the lease lifecycle's invariants over random sequences of request, cancel, release, clock advance, driver and state.db failure, stop, kill and start", async () => {
    const strict = process.env["SIMLOCK_MODEL_STRICT"] === "1";
    const failure = await findModelFailure({
      describe: describeLeaseOperation,
      generate: generateLeaseOperation,
      name: "lease model",
      run: (operations, trace) => runLeaseSequence(operations, { strict, trace }),
      seeds: modelSeeds([1, 2, 3, 4]),
      sequenceLength: 30,
      sequencesPerSeed: 60,
    });

    expect(failure?.report).toBeUndefined();
  });
});
