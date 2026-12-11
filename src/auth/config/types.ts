import type { z } from "zod";

// why: the part of a strategy the config loader reads, apart from the strategy's code, so validating a config loads no strategy (no jose, no token store).
export interface AuthStrategyConfig {
  readonly key: string;
  readonly schema: z.ZodType;
  readonly defaults: unknown;
}
