import { describe, expect, it } from "vitest";
import type { BackendDefinition } from "../core/config/index.js";
import type { VirtualDevice } from "../driver-api/index.js";
import {
  backendRamFigures,
  recordedAndroidBackends,
  workerTagSources,
} from "./worker-composition.js";

const GIB = 1024 ** 3;

// why: a part of a decomposed module (ADR 0063 §2): the worker's wiring helpers are `worker-composition.ts`, a part of the daemon's composition root.
describe("backendRamFigures", () => {
  it("counts a backend's devices at the bytes its definition quotes from the worker's settings, and leaves out a backend that quotes none", () => {
    const definitions: readonly BackendDefinition[] = [
      { bytesPerDevice: () => GIB, id: "fake", imageTags: false, platform: "android" },
      {
        bytesPerDevice: (settings) => Number(settings["memoryMb"]) * 1024 ** 2,
        id: "sized",
        imageTags: false,
        platform: "android",
      },
      { id: "avd", imageTags: true, platform: "android" },
    ];

    expect(backendRamFigures(definitions, { memoryMb: 2048 })).toEqual({
      fake: GIB,
      sized: 2 * GIB,
    });
    expect(backendRamFigures(definitions, { memoryMb: 512 })).toEqual({
      fake: GIB,
      sized: GIB / 2,
    });
    expect(backendRamFigures([], { memoryMb: 512 })).toEqual({});
  });
});

describe("workerTagSources", () => {
  it("makes each ordinary worker tag a capability that reads available, and none of a tag equal to a backend id, which only that backend's devices carry", async () => {
    const sources = workerTagSources(["lab", "avd", "emulator", "redroid"], ["avd", "redroid"]);

    expect(sources.map((source) => source.name)).toEqual(["lab", "emulator"]);
    expect(await Promise.all(sources.map((source) => source.read()))).toEqual([
      { state: "available" },
      { state: "available" },
    ]);
    expect(workerTagSources(["avd"], [])).toHaveLength(1);
  });
});

describe("recordedAndroidBackends", () => {
  it("names each Android backend a record that still holds a device names, once, and none for a deleted record or a platform's other records", () => {
    const device = (
      backend: string | undefined,
      state: VirtualDevice["state"],
      platform = "android",
    ) => ({ physical: false, spec: { backend, platform }, state }) as unknown as VirtualDevice;

    expect(
      recordedAndroidBackends([
        device("avd", "ready"),
        device("redroid", "leased"),
        device("redroid", "shutdown"),
        device("gone", "deleted"),
        device(undefined, "ready"),
        device("simulator", "ready", "ios"),
      ]),
    ).toEqual(["avd", "redroid"]);
  });
});
