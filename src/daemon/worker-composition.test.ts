import { describe, expect, it } from "vitest";
import { baselinesOwner } from "../core/index.js";
import { androidSourceDataOwner } from "../drivers/android/testing.js";
import { openMemoryState } from "../state/testing.js";
import type { BackendDefinition } from "../driver-api/index.js";
import type { VirtualDevice } from "../driver-api/index.js";
import {
  backendRamFigures,
  recordedDeviceBackends,
  recordedSourceBackends,
  workerTagSources,
} from "./worker-composition.js";

const GIB = 1024 ** 3;

// why: a part of a decomposed module (ADR 0063 §2): the worker's wiring helpers are `worker-composition.ts`, a part of the daemon's composition root.
describe("backendRamFigures", () => {
  it("counts a backend's devices at the bytes its definition quotes from the worker's settings, and leaves out a backend that quotes none", () => {
    const definitions: readonly BackendDefinition[] = [
      {
        id: "fake",
        platform: "android",
        virtual: { bytesPerDevice: () => GIB, imageTags: false },
      },
      {
        id: "sized",
        platform: "android",
        virtual: {
          bytesPerDevice: (settings) => Number(settings["memoryMb"]) * 1024 ** 2,
          imageTags: false,
        },
      },
      { id: "avd", platform: "android", virtual: { imageTags: true } },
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

describe("recordedDeviceBackends", () => {
  it("names each backend of the platform a record that still holds a device names, once, and none for a deleted record or another platform's records", () => {
    const device = (
      backend: string | undefined,
      state: VirtualDevice["state"],
      platform = "android",
    ) => ({ physical: false, spec: { backend, platform }, state }) as unknown as VirtualDevice;

    const devices = [
      device("avd", "ready"),
      device("redroid", "leased"),
      device("redroid", "shutdown"),
      device("gone", "deleted"),
      device(undefined, "ready"),
      device("simctl", "ready", "ios"),
    ];
    expect(recordedDeviceBackends(devices, "android")).toEqual(["avd", "redroid"]);
    expect(recordedDeviceBackends(devices, "ios")).toEqual(["simctl"]);
  });
});

// why: ADR 0102 §3 and I16: a seed or a saved baseline on disk is a record that names a backend, so the sources stay reachable when the list leaves avd out.
describe("recordedSourceBackends", () => {
  const baseline = (platform: string, backend: string | null): string =>
    `INSERT INTO baselines (name, version, platform, model, os_version, mode, saved_at, source_id, backend)
     VALUES ('b-${platform}-${backend}', 1, '${platform}', 'model', '1', 'full', 'now', 'src-${platform}-${backend}', ${backend === null ? "NULL" : `'${backend}'`})`;
  const seed = `INSERT INTO android_source_data (source_id, kind, state, spec_key, model, os_version,
       image_tag, folder, avd_name, image_identity, emulator_version, created_at)
     VALUES ('seed-1', 'seed', 'ready', 'key', 'Pixel 9', '15', 'google_apis', '/sources/seed-1', 'simlock', 'image', '36.1', 1)`;

  it.each([
    { name: "an empty state names none", rows: [], expected: [] },
    { name: "a seed names avd", rows: [seed], expected: ["avd"] },
    {
      name: "an Android baseline names its backend",
      rows: [baseline("android", "fake")],
      expected: ["fake"],
    },
    {
      name: "an Android baseline that names none is avd's",
      rows: [baseline("android", null)],
      expected: ["avd"],
    },
    { name: "an iOS baseline is not Android's", rows: [baseline("ios", "simctl")], expected: [] },
  ])("$name", async ({ rows, expected }) => {
    const state = await openMemoryState([androidSourceDataOwner, baselinesOwner]);
    try {
      for (const row of rows) state.database.exec(row);

      expect([...recordedSourceBackends(state.database, "android", "avd")].sort()).toEqual(
        expected,
      );
    } finally {
      state.close();
    }
  });

  it("names the default backend of iOS for a baseline of it that names none, and a saved iOS baseline's own", async () => {
    const state = await openMemoryState([baselinesOwner]);
    try {
      state.database.exec(baseline("ios", null));
      state.database.exec(baseline("ios", "fakesim"));
      state.database.exec(baseline("android", "fake"));

      expect([...recordedSourceBackends(state.database, "ios", "simctl")].sort()).toEqual([
        "fakesim",
        "simctl",
      ]);
    } finally {
      state.close();
    }
  });

  it("names none when the state holds neither table", async () => {
    const state = await openMemoryState([]);
    try {
      expect(recordedSourceBackends(state.database, "android", "avd")).toEqual([]);
    } finally {
      state.close();
    }
  });
});
