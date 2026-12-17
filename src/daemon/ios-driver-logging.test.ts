import { describe, expect, it } from "vitest";

import { loadTestRegistry } from "../core/testing.js";
import { EventBus } from "../bus/index.js";
import { FakeClock } from "../ports/clock/index.js";
import { JsonLinesLogger, MemoryLogSink, type Logger } from "../ports/logging/index.js";
import type { RegistryDevices } from "./driver-device-id.js";
import { logSilenceFailure, logSlimSkipped, logWindowFailure } from "./ios-driver-logging.js";

const UDID = "22CC76C9-90EC-480F-B94F-B1522949F549";

async function registryHolding(udid: string | undefined) {
  const clock = new FakeClock();
  const registry = await loadTestRegistry({
    clock,
    eventBus: new EventBus(clock),
    idGenerator: { generate: () => "sim" },
  });
  if (udid !== undefined) {
    await registry.registerDevice({
      driverData: { fakeDeviceId: udid },
      driverDeviceId: udid,
      provisionDuration: 0,
      spec: { physical: false, model: "iPhone 17", osVersion: "27.2", platform: "ios" },
    });
  }
  return registry;
}

interface LogRow<Fact> {
  readonly name: string;
  readonly log: (logger: Logger, registry: RegistryDevices) => (fact: Fact) => void;
  readonly message: string;
  readonly fact: Fact;
  readonly extra: Record<string, string>;
}

function row<Fact>(value: LogRow<Fact>): LogRow<unknown> {
  return value as LogRow<unknown>;
}

describe("the iOS driver's failure logs", () => {
  it.each([
    row({
      name: "silence",
      log: logSilenceFailure,
      message: "Could not silence iOS simulator",
      fact: { deviceId: UDID, detail: "timed out" },
      extra: {},
    }),
    row({
      name: "window",
      log: logWindowFailure,
      message: "Could not open a window for iOS simulator",
      fact: { deviceId: UDID, detail: "timed out" },
      extra: {},
    }),
    row({
      name: "slim skipped",
      log: logSlimSkipped,
      message: "Skipped iOS device slim",
      fact: { deviceId: UDID, detail: "timed out", reason: "apply-failed" as const },
      extra: { reason: "apply-failed" },
    }),
  ])(
    "logs one warning for $name that names the simulator by the registry's device id, or by driverDeviceId when the registry holds none",
    async ({ log, message, fact, extra }) => {
      for (const { holds, named } of [
        { holds: UDID, named: { deviceId: "dev_sim" } },
        { holds: undefined, named: { driverDeviceId: UDID } },
      ]) {
        const sink = new MemoryLogSink();
        const logger = new JsonLinesLogger({ clock: new FakeClock(), level: "debug", sink });

        log(logger, await registryHolding(holds))(fact);

        expect(sink.records).toEqual([
          expect.objectContaining({
            fields: { ...named, detail: "timed out", ...extra },
            level: "warn",
            message,
          }),
        ]);
      }
    },
  );
});
