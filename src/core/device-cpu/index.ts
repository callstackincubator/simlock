import type { EventBus } from "../../bus/index.js";
import type { Clock } from "../../ports/clock/index.js";
import type { Logger } from "../../ports/logging/index.js";
import type { ProcessTable } from "../../ports/supervision/index.js";
import type { Driver } from "../../driver-api/index.js";
import type { Registry } from "../registry.js";

export interface DeviceCpuOptions {
  readonly clock: Clock;
  readonly drivers: readonly Driver[];
  readonly eventBus: EventBus;
  readonly logger: Logger;
  readonly processTable: ProcessTable;
  readonly registry: Registry;
}

export interface DeviceCpu {
  start(): void;
}

export function createDeviceCpu(_options: DeviceCpuOptions): DeviceCpu {
  return { start() {} };
}
