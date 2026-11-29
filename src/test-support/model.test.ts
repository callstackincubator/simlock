import { describe, expect, it } from "vitest";

import { findModelFailure, type Model, modelSeeds } from "./model.js";

/** why: a toy system that breaks once a sequence holds a 7 and, later, a 3. */
function toyModel(overrides: Partial<Model<number>> = {}): Model<number> {
  return {
    describe: (operation) => `push ${String(operation)}`,
    generate: (random) => random.int(10),
    name: "toy",
    run: async (operations, trace) => {
      for (const operation of operations) trace?.(`saw ${String(operation)}`);
      const seven = operations.indexOf(7);
      return seven >= 0 && operations.indexOf(3, seven) >= 0 ? "a 3 follows a 7" : undefined;
    },
    seeds: [11],
    sequenceLength: 40,
    sequencesPerSeed: 20,
    ...overrides,
  };
}

describe("model runner", () => {
  it("reports a broken invariant with its seed, the shortest sequence and the state after each operation, the same on every run", async () => {
    const first = await findModelFailure(toyModel());
    const second = await findModelFailure(toyModel());

    expect(first?.shortest).toStrictEqual([7, 3]);
    expect(first?.report).toBe(
      [
        "toy: seed 11, sequence 1 of 20 broke an invariant.",
        "Invariant: a 3 follows a 7",
        "Shortest sequence found (2 of 40 operations):",
        "  1. push 7",
        "  2. push 3",
        "State after each operation:",
        "  saw 7",
        "  saw 3",
        "Rerun: SIMLOCK_MODEL_SEED=11 pnpm exec vitest run --project unit <this file>",
      ].join("\n"),
    );
    expect(second?.report).toBe(first?.report);
  });

  it("answers nothing when no sequence breaks an invariant, and reads a thrown error as a break", async () => {
    const holds = await findModelFailure(toyModel({ run: async () => undefined }));
    const throws = await findModelFailure(
      toyModel({
        run: async (operations) => {
          if (operations.includes(5)) throw new Error("boom");
          return undefined;
        },
      }),
    );

    expect(holds).toBeUndefined();
    expect(throws?.shortest).toStrictEqual([5]);
    expect(throws?.violation).toContain("threw Error: boom");
  });

  it("uses the fixed seeds, adds one fresh printed seed in CI, and runs SIMLOCK_MODEL_SEED alone", () => {
    const printed: string[] = [];
    const log = (line: string) => printed.push(line);

    expect(modelSeeds([1, 2], {}, log)).toStrictEqual([1, 2]);
    expect(modelSeeds([1, 2], { CI: "true", SIMLOCK_MODEL_SEED: "77" }, log)).toStrictEqual([77]);
    expect(printed).toStrictEqual([]);

    const inCi = modelSeeds([1, 2], { CI: "true" }, log);
    expect(inCi.slice(0, 2)).toStrictEqual([1, 2]);
    expect(inCi).toHaveLength(3);
    expect(printed).toStrictEqual([
      `model test: fresh seed ${String(inCi[2])} (rerun with SIMLOCK_MODEL_SEED=${String(inCi[2])})`,
    ]);
    expect(() => modelSeeds([1], { SIMLOCK_MODEL_SEED: "abc" }, log)).toThrow(
      'SIMLOCK_MODEL_SEED must be a whole number, got "abc"',
    );
  });
});
