import type { SystemStats } from "../../../ports/stats/index.js";
import type { Validator } from "../../../shared/validation/index.js";
import type { CapacityStrategy, CapacityStrategyDefinition } from "../strategy.js";
import { fixedStrategy } from "./fixed/index.js";
import { resourceStrategy } from "./resource/index.js";

export const capacityStrategies = {
  fixed: fixedStrategy,
  resource: resourceStrategy,
} as const;

export const DEFAULT_CAPACITY_STRATEGY = "resource";

export type CapacityStrategyName = keyof typeof capacityStrategies;

export const capacityStrategyNames = Object.keys(
  capacityStrategies,
) as readonly CapacityStrategyName[];

type OptionsFor<Name extends CapacityStrategyName> =
  (typeof capacityStrategies)[Name] extends CapacityStrategyDefinition<Name, infer Options>
    ? Options
    : never;

export type CapacityConfig = {
  [Name in CapacityStrategyName]: {
    readonly strategy: Name;
    readonly config: OptionsFor<Name>;
  };
}[CapacityStrategyName];

export function isCapacityStrategyName(value: unknown): value is CapacityStrategyName {
  return typeof value === "string" && value in capacityStrategies;
}

export function capacityStrategyValidator(name: CapacityStrategyName): Validator {
  return capacityStrategies[name].validator;
}

export function defaultCapacityOptions<Name extends CapacityStrategyName>(
  name: Name,
  systemStats: SystemStats,
): OptionsFor<Name> {
  return capacityStrategies[name].defaults(systemStats) as OptionsFor<Name>;
}

export function createCapacityStrategy(
  capacity: CapacityConfig,
  systemStats: SystemStats,
  backendBytesPerDevice?: Readonly<Record<string, number>>,
): CapacityStrategy {
  const definition = capacityStrategies[capacity.strategy] as CapacityStrategyDefinition<
    CapacityStrategyName,
    unknown
  >;
  const config =
    capacity.strategy === "resource" && backendBytesPerDevice !== undefined
      ? { ...capacity.config, backendBytesPerDevice }
      : capacity.config;
  return definition.create(config, systemStats);
}

export type { ResourceStrategyOptions } from "./resource/index.js";
