import { describe, expect, it } from "vitest";

import { readyTransitionUpdate } from "../core/testing.js";
import { BackendRejectedError, DriverCrashError } from "../driver-api/index.js";
import { androidPlatformOver } from "../drivers/android/testing.js";
import { testBackendModule } from "../drivers/platform/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { advanceUntil } from "../test-support/advance-until.js";
import { businessEvent } from "../test-support/events.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

// why: B13 (ADR 0131): Android's `confirmReadyBeforeGrant` is a part of the platform driver, so a worker that runs only a test backend confirms a warm device as one that runs `avd` does.
describe("Dispatcher: a warm Android device on a worker that runs only a test backend", () => {
  const LEASE = {
    model: "Pixel 7",
    osVersion: "34",
    platform: "android",
    requesterId: "a",
  } as const;

  async function worker(options: { readonly engineAnswers: () => boolean }) {
    const clock = new FakeClock(1_000);
    const down = new BackendRejectedError("engine-unreachable", "the engine does not answer");
    const probe = testBackendModule({
      clock,
      engineDown: () => (options.engineAnswers() ? undefined : down),
      fake: {
        availableOsVersions: ["34"],
        knownModels: ["Pixel 7"],
        modelClasses: { "Pixel 7": "phone" },
      },
      id: "probe",
      keepFakeData: true,
      platform: "android",
    });
    const { driver } = await androidPlatformOver({
      clock,
      listed: ["probe"],
      modules: [probe],
      shared: { confirmReadyBeforeGrant: true },
    });
    const built = await buildDispatcher({ clock, extraDrivers: [driver] });
    // why: the device the worker holds ready, made by the backend's own fake as an earlier boot left it.
    const spec = { backend: "probe", ...LEASE, physical: false } as const;
    const made = await probe.fake.provision(await probe.fake.resolveSpec(spec));
    const ready = await probe.fake.makeReady(made, { mode: "full", purpose: "prepare" });
    const registered = await built.registry.registerDevice({
      driverData: made.driverData,
      driverDeviceId: made.deviceId,
      provisionDuration: 0,
      spec: {
        backend: "probe",
        model: "Pixel 7",
        osVersion: "34",
        physical: false,
        platform: "android",
      },
    });
    await built.registry.transitionDevice(
      registered.id,
      "ready",
      businessEvent("device.ready", { bootDuration: 0, deviceId: registered.id }),
      readyTransitionUpdate(ready),
    );
    return { ...built, clock, probe, registered };
  }

  it("grants the ready device when it answers the confirmation, and not when it no longer answers", async () => {
    const answering = await worker({ engineAnswers: () => true });
    const granted = await answering.dispatcher.dispatch("lease.request", LEASE, session());
    expect(granted.device.id, "a device that answers is the warm grant").toBe(
      answering.registered.id,
    );
    expect(
      answering.probe.fake.calls.filter((call) => call.operation === "makeReady"),
    ).toHaveLength(2);

    const silent = await worker({ engineAnswers: () => true });
    silent.probe.fake.failOn(
      "makeReady",
      2,
      new DriverCrashError("the emulator no longer answers"),
    );
    const other = await silent.dispatcher.dispatch("lease.request", LEASE, session());
    expect(other.device.id, "a device that does not answer is not granted").not.toBe(
      silent.registered.id,
    );
    expect(
      silent.registry.snapshot.devices.find((device) => device.id === silent.registered.id)?.state,
      "the device that did not answer is not leased",
    ).not.toBe("leased");
  });

  it("confirms the ready device of a backend that started only at a later check", async () => {
    let engineAnswers = false;
    const late = await worker({ engineAnswers: () => engineAnswers });
    late.probe.fake.failOn("makeReady", 2, new DriverCrashError("the emulator no longer answers"));
    engineAnswers = true;
    await advanceUntil(late.clock, () => late.probe.started.running > 0, {
      stepMs: 30_000,
      withinMs: 30_000,
    });

    const grant = await late.dispatcher.dispatch("lease.request", LEASE, session());

    expect(grant.device.id).not.toBe(late.registered.id);
    expect(
      late.registry.snapshot.devices.find((device) => device.id === late.registered.id)?.state,
    ).not.toBe("leased");
  });
});
