import { describe, expect, it } from "vitest";

import { findModelFailure, modelSeeds } from "../test-support/model.js";
import {
  ALLOWANCES,
  describeLeaseOperation,
  generateLeaseOperation,
  runLeaseSequence,
} from "./test-lease-model.js";

describe("lease model", () => {
  // why: 6,000 operations against the model, over a second of work on an idle machine and past the lane's
  // 20 s on a busy one (#2141). It reads no real time, so a longer limit changes nothing it proves.
  it(
    "keeps the queue's and the lease lifecycle's invariants over random sequences of request, cancel, release, clock advance, driver and state.db failure, stop, kill and start",
    { timeout: 120_000 },
    async () => {
      const strict = strictAllowances(process.env["SIMLOCK_MODEL_STRICT"]);
      const failure = await findModelFailure({
        describe: describeLeaseOperation,
        generate: generateLeaseOperation,
        name: "lease model",
        run: (operations, trace) => runLeaseSequence(operations, { strict, trace }),
        seeds: modelSeeds([1, 2, 3, 4]),
        sequenceLength: 30,
        sequencesPerSeed: 50,
      });

      expect(failure?.report).toBeUndefined();
    },
  );
});

/** why: `SIMLOCK_MODEL_STRICT=all`, or allowance numbers like `1,4`, takes those allowances away. */
function strictAllowances(value: string | undefined): ReadonlySet<number> {
  if (value === undefined || value === "") return new Set();
  if (value === "all") return new Set(Object.values(ALLOWANCES));
  return new Set(value.split(",").map(Number));
}
