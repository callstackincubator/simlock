import { describe, expect, it } from "vitest";

import { EventBus } from "../bus/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import { Doctor } from "./doctor.js";
import { SerializedDecision } from "./domain/index.js";
import { config, loadRegistry } from "./test-doctor.js";

// why: pure logic with many cases: Doctor's classification of a tag list against the backends this worker runs, built directly over a fake driver.
describe("Doctor: tags that name a backend", () => {
  async function findings(options: {
    readonly running: readonly string[];
    /** why: the simulator backends an iOS driver runs; absent means the worker has no iOS driver. */
    readonly iosRunning?: readonly string[];
    readonly lists: readonly { readonly key: string; readonly tags: readonly string[] }[];
  }) {
    const clock = new FakeClock(10_000);
    const eventBus = new EventBus(clock);
    const base = config();
    const doctor = new Doctor({
      backendTags: {
        // why: only a backend with a virtual part is reserved as a tag: a phone's `adb` is an ordinary tag.
        backends: [
          { id: "avd", platform: "android" },
          { id: "redroid", platform: "android" },
          { id: "simctl", platform: "ios" },
        ],
        lists: options.lists,
      },
      clock,
      config: {
        ...base,
        android: { virtualDevices: true },
        ios: { ...base.ios, virtualDevices: true },
      },
      decisions: new SerializedDecision(),
      drivers: [
        new FakeDriver({
          backends: options.running.map((id) => ({ id })),
          clock,
          platform: "android",
        }),
        ...(options.iosRunning === undefined
          ? []
          : [
              new FakeDriver({
                backends: options.iosRunning.map((id) => ({ id })),
                clock,
                platform: "ios",
              }),
            ]),
      ],
      eventBus,
      registry: await loadRegistry(clock, eventBus),
    });
    const report = await doctor.reconcile();
    return report.findings.filter((finding) => finding.kind === "tag-names-absent-backend");
  }

  it("warns tag-names-absent-backend for a worker tag or android.virtualTags entry equal to a backend this worker does not run, and for no other tag", async () => {
    expect(
      await findings({
        running: ["redroid"],
        lists: [{ key: "android.virtualTags", tags: ["redroid", "emulator"] }],
      }),
      "running",
    ).toEqual([]);

    expect(
      await findings({
        running: ["avd"],
        lists: [{ key: "android.virtualTags", tags: ["redroid", "emulator"] }],
      }),
      "not running",
    ).toEqual([
      {
        key: "android.virtualTags",
        kind: "tag-names-absent-backend",
        message:
          'Tag "redroid" in android.virtualTags names the redroid backend, which this worker does not run',
        remedy: "list redroid in android.virtualDevices, or remove the tag",
        tag: "redroid",
      },
    ]);

    expect(
      await findings({
        running: ["redroid"],
        lists: [{ key: "tags", tags: ["avd", "emulator"] }],
      }),
      "worker tags",
    ).toMatchObject([{ key: "tags", tag: "avd" }]);

    expect(
      await findings({
        running: [],
        lists: [
          { key: "tags", tags: ["avd"] },
          { key: "android.virtualTags", tags: ["redroid"] },
        ],
      }),
      "both lists",
    ).toMatchObject([
      { key: "tags", tag: "avd" },
      { key: "android.virtualTags", tag: "redroid" },
    ]);
  });

  it("warns for simctl in tags or ios.virtualTags on a worker with no simulators, with the iOS remedy, and for no backend a phone has", async () => {
    const lists = [
      { key: "tags", tags: ["simctl", "adb", "devicectl"] },
      { key: "ios.virtualTags", tags: ["simctl"] },
    ];
    expect(await findings({ lists, running: ["avd"], iosRunning: ["simctl"] }), "running").toEqual(
      [],
    );
    expect(await findings({ lists, running: ["avd"] }), "no simulators").toEqual([
      {
        key: "tags",
        kind: "tag-names-absent-backend",
        message: 'Tag "simctl" in tags names the simctl backend, which this worker does not run',
        remedy: "turn on ios.virtualDevices, or remove the tag",
        tag: "simctl",
      },
      {
        key: "ios.virtualTags",
        kind: "tag-names-absent-backend",
        message:
          'Tag "simctl" in ios.virtualTags names the simctl backend, which this worker does not run',
        remedy: "turn on ios.virtualDevices, or remove the tag",
        tag: "simctl",
      },
    ]);
  });
});
