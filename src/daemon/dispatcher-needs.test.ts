import { describe, expect, it } from "vitest";

import { BootTimeoutError, DriverCrashError } from "../driver-api/index.js";
import { SLIM_FEATURE_NAMES } from "../contract/slim-features/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { classifyError } from "./error-code.js";
import { buildDispatcher, grantedOnceSettled, seedSlimDevice, session } from "./test-dispatcher.js";

describe("Dispatcher: lease.request with needs", () => {
  it("a client leases with needs and is granted a device reporting it", async () => {
    const needs = ["push", "contacts"];
    const ask = {
      model: "iPhone 17 Pro",
      platform: "ios",
      mode: "slim",
      osVersion: "26.5",
    } as const;

    const slimmed = await buildDispatcher({ driverOptions: { slimmableOsVersions: ["26.5"] } });
    const granted = await slimmed.dispatcher.dispatch(
      "lease.request",
      { ...ask, needs },
      session(),
    );
    const listed = await slimmed.dispatcher.dispatch(
      "list.get",
      { kind: "devices" },
      session({ role: "admin" }),
    );
    const status = await slimmed.dispatcher.dispatch("status.get", {}, session());
    expect(granted.device).toMatchObject({ needs, mode: "slim" });
    expect(
      slimmed.driver.calls.find((call) => call.operation === "makeReady")?.arguments[1],
    ).toMatchObject({ needs, mode: "slim", purpose: "prepare" });
    expect(
      (listed as { id: string; needs?: string[] }[]).find((d) => d.id === granted.device.id),
    ).toMatchObject({ needs });
    expect(status.devices?.find((d) => d.id === granted.device.id)).toMatchObject({ needs });
    expect(
      slimmed.eventBus.replay().find((event) => event.event === "lease.requested")?.payload,
    ).toMatchObject({ requestSpec: { needs } });

    // why: a ready device is booted again only when the worker turns a need off (ADR 0105 §4); each answer is one fake driver.
    for (const slimTurnsOff of [true, false]) {
      const warm = await buildDispatcher({
        driverOptions: { slimTurnsOff, slimmableOsVersions: ["26.5"] },
      });
      const registered = await seedSlimDevice(warm, "ready");
      const seededCalls = warm.driver.calls.length;
      const grantedWarm = await warm.dispatcher.dispatch(
        "lease.request",
        { ...ask, needs },
        session(),
      );
      const after = warm.driver.calls.slice(seededCalls);
      expect(grantedWarm.device, String(slimTurnsOff)).toMatchObject({
        id: registered.id,
        mode: "slim",
        needs,
      });
      expect(
        after
          .filter((call) => call.operation === "shutdown" || call.operation === "makeReady")
          .map((call) => call.operation),
        String(slimTurnsOff),
      ).toEqual(slimTurnsOff ? ["shutdown", "makeReady"] : []);
      if (slimTurnsOff) {
        expect(after.find((call) => call.operation === "makeReady")?.arguments[1]).toMatchObject({
          needs,
          mode: "slim",
          purpose: "prepare",
        });
      }
      expect(
        warm.eventBus.replay().find((event) => event.event === "lease.granted")?.payload,
      ).toMatchObject({ source: slimTurnsOff ? "booted" : "warm" });
    }

    const cold = await buildDispatcher({ driverOptions: { slimmableOsVersions: ["26.5"] } });
    const shutDown = await seedSlimDevice(cold, "shutdown");
    const grantedCold = await cold.dispatcher.dispatch(
      "lease.request",
      { ...ask, needs },
      session(),
    );
    expect(grantedCold.device, "shut-down device").toMatchObject({
      id: shutDown.id,
      mode: "slim",
      needs,
    });
    expect(
      cold.driver.calls.filter((call) => call.operation === "makeReady").at(-1)?.arguments[1],
      "shut-down device",
    ).toMatchObject({ needs, mode: "slim", purpose: "prepare" });

    const granting = async (
      input: Record<string, unknown>,
      build: Parameters<typeof buildDispatcher>[0] = {},
    ) => {
      const built = await buildDispatcher({
        ...build,
        driverOptions: { slimmableOsVersions: ["26.5"], ...build.driverOptions },
      });
      const lease = await built.dispatcher.dispatch(
        "lease.request",
        { ...ask, ...input } as never,
        session(),
      );
      const makeReady = built.driver.calls.filter((call) => call.operation === "makeReady").at(-1)
        ?.arguments[1];
      return { built, lease, makeReady };
    };

    const full = await granting({ mode: "full", needs });
    expect(full.lease.device, "full").toMatchObject({ mode: "full", needs });
    expect(full.makeReady, "full").not.toHaveProperty("needs");

    const defaultFull = await granting(
      { mode: undefined, needs },
      { engine: { defaultModes: { ios: "full" } } },
    );
    expect(defaultFull.lease.device, "default full").toMatchObject({ mode: "full", needs });

    const unslimmable = await granting(
      { needs, osVersion: "18.4" },
      { driverOptions: { availableOsVersions: ["18.4", "26.5"] } },
    );
    expect(unslimmable.lease.device, "unslimmable").toMatchObject({ mode: "full", needs });
    expect(unslimmable.makeReady, "unslimmable").not.toHaveProperty("needs");

    const both = await granting({ except: ["store"], needs });
    expect(both.lease.device, "both").toMatchObject({ except: ["store"], needs });
    expect(both.makeReady, "both").toMatchObject({ except: ["store"], needs });

    const others = await buildDispatcher({
      extraDrivers: [
        new FakeDriver({
          availableOsVersions: ["36"],
          clock: new FakeClock(1_000),
          platform: "android",
        }),
      ],
      physicalDevices: [
        {
          createdAt: 1,
          driverDeviceId: "00008110-001A2B3C4D5E",
          enrolledApps: [],
          id: "dev_phys",
          spec: { class: "phone", model: "iPhone 15", osVersion: "18.4" },
          state: "ready",
        },
      ],
    });
    await others.engine.convergeRunningCapacity();
    others.driver.setPhysicalPresence("00008110-001A2B3C4D5E", true);
    const android = await others.dispatcher.dispatch(
      "lease.request",
      { model: "Pixel 8", needs, osVersion: "36", platform: "android", requesterId: "a" },
      session(),
    );
    expect(android.device, "android").toMatchObject({ needs });
    const phone = await others.dispatcher.dispatch(
      "lease.request",
      { model: "iPhone 15", needs, physical: true, platform: "ios", requesterId: "b" },
      session(),
    );
    expect(phone.device, "physical").not.toHaveProperty("needs");

    const bases = await buildDispatcher({
      driverOptions: { slimmableOsVersions: ["26.5"] },
      engine: { defaultModes: { ios: "full" } },
    });
    const baseline = async (name: string, mode: "slim" | "full", principal: string) => {
      const lease = await bases.dispatcher.dispatch(
        "lease.request",
        { ...ask, mode, requesterId: principal },
        session({ principal }),
      );
      await bases.dispatcher.dispatch(
        "baseline.save",
        { leaseId: lease.lease.id, name },
        session({ principal, role: "admin" }),
      );
    };
    await baseline("slim-base", "slim", "tok_a");
    await baseline("full-base", "full", "tok_b");
    const fromSlim = await bases.dispatcher.dispatch(
      "lease.request",
      { baseline: "slim-base", needs, platform: "ios" },
      session({ principal: "tok_c" }),
    );
    expect(fromSlim.device, "slim baseline").toMatchObject({ mode: "slim", needs });
    expect(
      bases.driver.calls.filter((call) => call.operation === "makeReady").at(-1)?.arguments[1],
      "slim baseline",
    ).toMatchObject({ needs });
    const fromFull = await bases.dispatcher.dispatch(
      "lease.request",
      { baseline: "full-base", needs, platform: "ios" },
      session({ principal: "tok_d" }),
    );
    expect(fromFull.device, "full baseline").toMatchObject({ mode: "full", needs });
  });
});

describe("Dispatcher: a lease.request's needs is checked before anything is resolved", () => {
  it("a client's needs is refused with BAD_REQUEST and the reason, and a non-list with the type's own refusal", async () => {
    const ask = {
      mode: "slim",
      model: "iPhone 17 Pro",
      needs: ["push"],
      osVersion: "26.5",
      platform: "ios",
    } as const;
    const attempt = async (input: unknown) => {
      const built = await buildDispatcher({ driverOptions: { slimmableOsVersions: ["26.5"] } });
      return built.dispatcher.dispatch("lease.request", input as never, session()).then(
        () => undefined,
        (error: unknown) => error,
      );
    };

    expect(await attempt(ask)).toBeUndefined();
    const known = `known: ${SLIM_FEATURE_NAMES.join(", ")}`;
    const refusals: readonly [string, unknown, string][] = [
      ["none named", { ...ask, needs: [] }, "needs names 1 to 32 features"],
      [
        "too many",
        { ...ask, needs: Array.from({ length: 33 }, () => "push") },
        "needs names 1 to 32 features",
      ],
      ["capitalised", { ...ask, needs: ["Push"] }, `needs: "Push" is not a slim feature; ${known}`],
      [
        "no such feature",
        { ...ask, needs: ["location"] },
        `needs: "location" is not a slim feature; ${known}`,
      ],
      ["twice", { ...ask, needs: ["push", "push"] }, 'needs names "push" twice'],
    ];
    for (const [label, input, message] of refusals) {
      const error = await attempt(input);
      expect(classifyError(error), label).toBe("BAD_REQUEST");
      expect((error as Error).message, label).toContain(message);
    }

    const notAList = await attempt({ ...ask, needs: "push" });
    expect(classifyError(notAList), "not a list").toBe("BAD_REQUEST");
    expect((notAList as Error).message, "not a list").toContain("expected array");
  });
});

describe("Dispatcher: a failed boot of a lease with needs", () => {
  it("is never granted when the worker turns a need off, and counts once toward the request's one retry, as a plain slim boot does for a met need", async () => {
    const ask = {
      mode: "slim",
      model: "iPhone 17 Pro",
      needs: ["push"],
      osVersion: "26.5",
      platform: "ios",
    } as const;
    const crash = new DriverCrashError("simulator never booted");
    const timedOut = new BootTimeoutError("dev_1", "never ready");
    const build = (slimTurnsOff = true) =>
      buildDispatcher({ driverOptions: { slimTurnsOff, slimmableOsVersions: ["26.5"] } });
    const settled = (built: Awaited<ReturnType<typeof build>>) =>
      grantedOnceSettled(
        built.dispatcher.dispatch("lease.request", ask, session()).then(
          (granted) => granted,
          (error: unknown) => error ?? "granted",
        ),
      );
    const rejectionReason = (built: Awaited<ReturnType<typeof build>>) =>
      (
        built.eventBus.replay().find((event) => event.event === "lease.rejected")?.payload as
          | { reason: string }
          | undefined
      )?.reason;
    const stateOf = (built: Awaited<ReturnType<typeof build>>, id: string) =>
      built.registry.snapshot.devices.find((device) => device.id === id)?.state;

    // why: call 1 of makeReady is the seed's own boot; the lease's own is call 2.
    const prepareFails = await build();
    const seededPrepare = await seedSlimDevice(prepareFails, "ready");
    prepareFails.driver.failOn("makeReady", 2, crash);
    const afterPrepare = (await settled(prepareFails)) as Awaited<
      ReturnType<typeof prepareFails.dispatcher.dispatch<"lease.request">>
    >;
    expect(afterPrepare, "a ready device whose prepare failed").toHaveProperty("device");
    expect(afterPrepare.device.id).not.toBe(seededPrepare.id);
    expect(afterPrepare.device).toMatchObject({ mode: "slim", needs: ask.needs });
    expect(stateOf(prepareFails, seededPrepare.id)).toBe("deleted");
    expect(
      prepareFails.eventBus
        .replay()
        .filter((event) => event.event === "lease.granted")
        .map((event) => (event.payload as { deviceId: string }).deviceId),
    ).toEqual([afterPrepare.device.id]);

    const bootFails = await build();
    const seededShut = await seedSlimDevice(bootFails, "shutdown");
    bootFails.driver.failOn("makeReady", 2, crash);
    const afterBoot = (await settled(bootFails)) as { device: { id: string } };
    expect(afterBoot, "a shut-down device whose boot failed").toHaveProperty("device");
    expect(afterBoot.device.id).not.toBe(seededShut.id);
    expect(stateOf(bootFails, seededShut.id)).toBe("deleted");

    const twice = await build();
    twice.driver.failOn("provision", 1, crash);
    twice.driver.failOn("makeReady", 1, crash);
    expect(classifyError(await settled(twice))).toBe("PROVISION_FAILED");
    expect(rejectionReason(twice), "a counted failure").not.toBe("boot-timeout");

    for (const state of ["ready", "shutdown"] as const) {
      const counted = await build();
      await seedSlimDevice(counted, state);
      // why: call 1 of makeReady and of provision is the seed's own; call 2 of each is the waiter's.
      counted.driver.failOn("makeReady", 2, crash);
      counted.driver.failOn("provision", 2, crash);
      expect(classifyError(await settled(counted)), state).toBe("PROVISION_FAILED");
    }

    const retried = await build();
    retried.driver.failOn("makeReady", 1, timedOut);
    expect(
      (await settled(retried)) as { device: unknown },
      "a new device whose boot failed",
    ).toMatchObject({
      device: { mode: "slim", needs: ask.needs },
    });

    // why: with every need met the boot is a plain slim boot's: a timeout on a new device ends `boot-timeout`, and a failed shut-down boot is rejected.
    const metTimeout = await build(false);
    metTimeout.driver.failOn("makeReady", 1, timedOut);
    expect(classifyError(await settled(metTimeout))).toBe("PROVISION_FAILED");
    expect(rejectionReason(metTimeout), "a met need's new device").toBe("boot-timeout");

    const metShutdown = await build(false);
    await seedSlimDevice(metShutdown, "shutdown");
    metShutdown.driver.failOn("makeReady", 2, crash);
    expect(classifyError(await settled(metShutdown))).toBe("PROVISION_FAILED");
    expect(rejectionReason(metShutdown), "a met need's shut-down device").toBe("boot-timeout");
  });
});

describe("Dispatcher: a lease.request repeated under its idempotency key with needs", () => {
  it("matches only when its needs are the same set, and is an IDEMPOTENCY_CONFLICT otherwise", async () => {
    const ask = {
      idempotencyKey: "key-1",
      mode: "slim",
      model: "iPhone 17 Pro",
      osVersion: "26.5",
      platform: "ios",
    } as const;
    const built = await buildDispatcher({ driverOptions: { slimmableOsVersions: ["26.5"] } });
    const first = await built.dispatcher.dispatch(
      "lease.request",
      { ...ask, needs: ["push", "contacts"] },
      session(),
    );

    const reordered = await built.dispatcher.dispatch(
      "lease.request",
      { ...ask, needs: ["contacts", "push"] },
      session(),
    );
    expect(reordered.lease.id).toBe(first.lease.id);

    for (const [label, repeat] of [
      ["other needs", { ...ask, needs: ["push"] }],
      ["no needs", ask],
    ] as const) {
      const conflict = await built.dispatcher
        .dispatch("lease.request", repeat, session())
        .catch((error: unknown) => error);
      expect(classifyError(conflict), label).toBe("IDEMPOTENCY_CONFLICT");
    }

    const plain = await built.dispatcher.dispatch(
      "lease.request",
      { ...ask, idempotencyKey: "key-2", requesterId: "b" },
      session(),
    );
    const withNeeds = await built.dispatcher
      .dispatch(
        "lease.request",
        { ...ask, idempotencyKey: "key-2", needs: ["push"], requesterId: "b" },
        session(),
      )
      .catch((error: unknown) => error);
    expect(plain.lease.id).toBeDefined();
    expect(classifyError(withNeeds), "needs added to a repeat").toBe("IDEMPOTENCY_CONFLICT");
  });
});
