/**
 * why: Test-only (excluded from the build): runs random sequences of operations against a system
 * and its invariants. One seed always makes the same sequences, so a failure is rerun from its
 * seed alone, and the failing sequence is cut down to the shortest one that still fails.
 */
import { randomInt } from "node:crypto";

export interface Random {
  /** why: a whole number from 0 up to, not including, `bound`. */
  int(bound: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
}

export interface Model<Operation> {
  readonly name: string;
  /** why: the seeds every run uses; a CI run adds one fresh seed and prints it. */
  readonly seeds: readonly number[];
  readonly sequencesPerSeed: number;
  readonly sequenceLength: number;
  /** why: an operation names its targets by role, never by a generated id, so any subset of a sequence is itself a sequence. */
  generate(random: Random): Operation;
  /** why: answers the first invariant the sequence broke, or `undefined`. A thrown error is a break too. `trace` gets one line of state per operation. */
  run(
    operations: readonly Operation[],
    trace?: (line: string) => void,
  ): Promise<string | undefined>;
  describe(operation: Operation): string;
}

export interface ModelFailure<Operation> {
  readonly seed: number;
  readonly sequence: number;
  readonly sequencesRun: number;
  readonly violation: string;
  readonly shortest: readonly Operation[];
  readonly report: string;
}

/** why: the variable a person sets to rerun one seed, the one a failure report names. */
export const MODEL_SEED_VARIABLE = "SIMLOCK_MODEL_SEED";

const SHRINK_RUN_LIMIT = 400;

/** why: mulberry32: 32 bits of state, the same numbers on every platform and Node version. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (probability) => next() < probability,
    int: (bound) => Math.floor(next() * bound),
    pick: (items) => items[Math.floor(next() * items.length)] as (typeof items)[number],
  };
}

/**
 * why: `SIMLOCK_MODEL_SEED` set: that seed alone. Else the fixed list, and in CI one fresh seed
 * more, printed so a failure it finds can be run again.
 */
export function modelSeeds(
  fixed: readonly number[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
  log: (line: string) => void = console.log,
): readonly number[] {
  const chosen = environment[MODEL_SEED_VARIABLE];
  if (chosen !== undefined && chosen !== "") {
    const seed = Number(chosen);
    if (!Number.isInteger(seed) || seed < 0) {
      throw new Error(`${MODEL_SEED_VARIABLE} must be a whole number, got "${chosen}"`);
    }
    return [seed];
  }
  if (environment["CI"] === undefined || environment["CI"] === "") return fixed;
  const fresh = randomInt(2 ** 32);
  log(
    `model test: fresh seed ${String(fresh)} (rerun with ${MODEL_SEED_VARIABLE}=${String(fresh)})`,
  );
  return [...fixed, fresh];
}

export async function findModelFailure<Operation>(
  model: Model<Operation>,
): Promise<ModelFailure<Operation> | undefined> {
  let sequencesRun = 0;
  for (const seed of model.seeds) {
    const random = seededRandom(seed);
    for (let sequence = 0; sequence < model.sequencesPerSeed; sequence += 1) {
      const operations = Array.from({ length: model.sequenceLength }, () => model.generate(random));
      sequencesRun += 1;
      const violation = await runSafely(model, operations);
      if (violation === undefined) continue;
      const shortest = await shrink(model, operations);
      const trace: string[] = [];
      const shortestViolation =
        (await runSafely(model, shortest, (line) => trace.push(line))) ?? violation;
      return {
        report: report(model, { seed, sequence, shortest, trace, violation: shortestViolation }),
        seed,
        sequence,
        sequencesRun,
        shortest,
        violation: shortestViolation,
      };
    }
  }
  return undefined;
}

async function runSafely<Operation>(
  model: Model<Operation>,
  operations: readonly Operation[],
  trace?: (line: string) => void,
): Promise<string | undefined> {
  try {
    return await model.run(operations, trace);
  } catch (error: unknown) {
    return `threw ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
  }
}

/** why: drops ever smaller runs of operations while the sequence still breaks an invariant, within a fixed number of reruns. */
async function shrink<Operation>(
  model: Model<Operation>,
  failing: readonly Operation[],
): Promise<readonly Operation[]> {
  let current = failing;
  let runs = 0;
  let size = Math.ceil(current.length / 2);
  while (size >= 1 && runs < SHRINK_RUN_LIMIT) {
    let removed = false;
    for (let start = 0; start + size <= current.length && runs < SHRINK_RUN_LIMIT;) {
      const candidate = [...current.slice(0, start), ...current.slice(start + size)];
      runs += 1;
      if ((await runSafely(model, candidate)) === undefined) {
        start += size;
      } else {
        current = candidate;
        removed = true;
      }
    }
    // why: single operations are tried again until a whole pass removes none.
    if (size > 1) size = Math.floor(size / 2);
    else if (!removed) break;
  }
  return current;
}

function report<Operation>(
  model: Model<Operation>,
  failure: {
    readonly seed: number;
    readonly sequence: number;
    readonly violation: string;
    readonly shortest: readonly Operation[];
    readonly trace: readonly string[];
  },
): string {
  const { seed, sequence, shortest, trace, violation } = failure;
  return [
    `${model.name}: seed ${String(seed)}, sequence ${String(sequence + 1)} of ${String(model.sequencesPerSeed)} broke an invariant.`,
    `Invariant: ${violation}`,
    `Shortest sequence found (${String(shortest.length)} of ${String(model.sequenceLength)} operations):`,
    ...shortest.map((operation, index) => `  ${String(index + 1)}. ${model.describe(operation)}`),
    ...(trace.length === 0
      ? []
      : ["State after each operation:", ...trace.map((line) => `  ${line}`)]),
    `Rerun: ${MODEL_SEED_VARIABLE}=${String(seed)} pnpm exec vitest run --project unit <this file>`,
  ].join("\n");
}
