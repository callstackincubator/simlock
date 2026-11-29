import { describe, expect, it } from "vitest";

import { findModelFailure, modelSeeds } from "../test-support/model.js";
import {
  ALLOWANCES,
  describeLeaseOperation,
  generateLeaseOperation,
  runLeaseSequence,
} from "./test-lease-model.js";

describe("lease model", () => {
  it("keeps the queue's and the lease lifecycle's invariants over random sequences of request, cancel, release, clock advance, driver and state.db failure, stop, kill and start", async () => {
    const strict = strictAllowances(process.env["SIMLOCK_MODEL_STRICT"]);
    const failure = await findModelFailure({
      describe: describeLeaseOperation,
      generate: generateLeaseOperation,
      name: "lease model",
      run: (operations, trace) => runLeaseSequence(operations, { strict, trace }),
      seeds: modelSeeds([1, 2, 3, 4]),
      sequenceLength: 30,
      sequencesPerSeed: 100,
    });

    expect(failure?.report).toBeUndefined();
  });
});

/** why: `SIMLOCK_MODEL_STRICT=all`, or allowance numbers like `1,4`, takes those allowances away. */
function strictAllowances(value: string | undefined): ReadonlySet<number> {
  if (value === undefined || value === "") return new Set();
  if (value === "all") return new Set(Object.values(ALLOWANCES));
  return new Set(value.split(",").map(Number));
}
