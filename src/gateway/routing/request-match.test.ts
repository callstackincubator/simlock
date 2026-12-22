import { describe, expect, it } from "vitest";

import { catalogFixture, statusFixture } from "../test-support.js";
import type { WorkerView } from "../worker-registry.js";
import { deviceFit, listsModel, matchRequest } from "./request-match.js";

function worker(entry: Parameters<typeof catalogFixture>[0][number]): WorkerView {
  return {
    capacity: statusFixture().capacity,
    catalog: catalogFixture([entry]).platforms,
    connection: "connected",
    devices: [],
    drained: false,
    id: "wrk_a",
    lastSeenAt: 1,
    leases: [],
  };
}

const PIXELS = {
  modelAliases: { "Pixel 7": ["pixel_7"], "Pixel 7 Legacy": ["pixel 7"] },
  platform: "android" as const,
  runtimes: ["35"],
};

describe("matchRequest", () => {
  it("matches a model name in another letter case and returns the worker's own name", () => {
    const view = worker({ models: ["iPhone 16 Pro"], platform: "ios", runtimes: ["26.0"] });

    expect(matchRequest(view, { model: "iphone 16 PRO", platform: "ios" })).toBe("iPhone 16 Pro");
  });

  it("matches a name the catalog lists as an alias, in any letter case", () => {
    const view = worker({ ...PIXELS, models: ["Pixel 7"] });

    expect(matchRequest(view, { model: "PIXEL_7", platform: "android" })).toBe("Pixel 7");
    expect(matchRequest(view, { model: "pixel_8", platform: "android" })).toBeUndefined();
  });

  it("when two models answer to a name, the first in models wins", () => {
    const request = { model: "pixel 7", platform: "android" as const };

    expect(
      matchRequest(worker({ ...PIXELS, models: ["Pixel 7", "Pixel 7 Legacy"] }), request),
    ).toBe("Pixel 7");
    expect(
      matchRequest(worker({ ...PIXELS, models: ["Pixel 7 Legacy", "Pixel 7"] }), request),
    ).toBe("Pixel 7 Legacy");
  });

  it("rejects a named runtime the catalog lists but does not pair with the model", () => {
    const view = worker({
      modelRuntimes: { "iPhone 17": ["18.0"] },
      models: ["iPhone 17"],
      platform: "ios",
      runtimes: ["18.0", "26.0"],
    });
    const request = { model: "iPhone 17", platform: "ios" as const };

    expect(matchRequest(view, { ...request, osVersion: "26.0" })).toBeUndefined();
    expect(matchRequest(view, { ...request, osVersion: "18.0" })).toBe("iPhone 17");
  });

  it("with no runtime named, needs the model to pair with at least one", () => {
    const request = { model: "iPhone 17", platform: "ios" as const };
    const unpaired = worker({
      modelRuntimes: { "iPhone 17": [] },
      models: ["iPhone 17"],
      platform: "ios",
      runtimes: ["26.0"],
    });
    const paired = worker({ models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] });

    expect(matchRequest(unpaired, request)).toBeUndefined();
    expect(matchRequest(paired, request)).toBe("iPhone 17");
  });

  it("does not match on another platform's catalog", () => {
    const view = worker({ models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] });

    expect(matchRequest(view, { model: "iPhone 17", platform: "android" })).toBeUndefined();
  });

  it("reads no inherited key as a pairing or an alias", () => {
    const view = worker({
      modelAliases: {},
      modelClasses: {} as const,
      modelRuntimes: {},
      models: ["constructor"],
      platform: "ios",
      runtimes: ["26.0"],
    });

    // why: No pairing: `modelRuntimes.constructor` is inherited, not a list of runtimes.
    expect(matchRequest(view, { model: "constructor", platform: "ios" })).toBeUndefined();
    // why: No alias: `modelAliases.constructor` is inherited, so asking for another name reads no
    // alias list for the model and moves on to the next one.
    const withNext = worker({
      modelAliases: {},
      modelClasses: {} as const,
      models: ["constructor", "iPhone 17"],
      platform: "ios",
      runtimes: ["26.0"],
    });
    expect(matchRequest(withNext, { model: "iPhone 17", platform: "ios" })).toBe("iPhone 17");
  });

  describe("with an image tag", () => {
    const TAGGED = {
      images: [
        { abi: "arm64-v8a", runtime: "34", tag: "google_apis" },
        { abi: "arm64-v8a", runtime: "35", tag: "google_apis_playstore" },
      ],
      models: ["Pixel 8"],
      platform: "android" as const,
      runtimes: ["34", "35"],
    };
    const tagged = {
      imageTag: "google_apis_playstore",
      model: "Pixel 8",
      platform: "android" as const,
    };

    it("matches a named runtime that has an image of the tag", () => {
      expect(matchRequest(worker(TAGGED), { ...tagged, osVersion: "35" })).toBe("Pixel 8");
    });

    it("rejects a named runtime that has images of other tags only", () => {
      expect(matchRequest(worker(TAGGED), { ...tagged, osVersion: "34" })).toBeUndefined();
    });

    it("with no runtime named, needs one runtime with an image of the tag", () => {
      expect(matchRequest(worker(TAGGED), tagged)).toBe("Pixel 8");
      expect(matchRequest(worker(TAGGED), { ...tagged, imageTag: "default" })).toBeUndefined();
    });

    it("rejects a tag whose image is for a runtime the model does not pair with", () => {
      const view = worker({ ...TAGGED, modelRuntimes: { "Pixel 8": ["34"] } });

      expect(matchRequest(view, tagged)).toBeUndefined();
    });

    it("rejects any tag on a catalog that lists no images", () => {
      const view = worker({ models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] });

      expect(
        matchRequest(view, { ...tagged, model: "iPhone 17", platform: "ios" }),
      ).toBeUndefined();
    });
  });

  describe("with a class", () => {
    const PHONES = {
      modelClasses: { "iPad Pro": "tablet", "iPhone 16": "phone", "iPhone 17": "phone" } as const,
      modelRuntimes: { "iPad Pro": ["26.0"], "iPhone 16": ["18.0"], "iPhone 17": ["26.0"] },
      models: ["iPad Pro", "iPhone 16", "iPhone 17"],
      platform: "ios" as const,
      runtimes: ["18.0", "26.0"],
    };
    const phone = { class: "phone" as const, platform: "ios" as const };

    it("matches a worker whose catalog lists a model of the class paired with a runtime that satisfies the constraint", () => {
      expect(matchRequest(worker(PHONES), phone)).toBeDefined();
      expect(matchRequest(worker(PHONES), { ...phone, osVersion: ">=26" })).toBeDefined();
      expect(matchRequest(worker(PHONES), { ...phone, osVersion: "18.0" })).toBeDefined();
    });

    it("does not match a worker whose models of the class pair only with runtimes outside the range", () => {
      expect(matchRequest(worker(PHONES), { ...phone, osVersion: "<18" })).toBeUndefined();
      expect(matchRequest(worker(PHONES), { ...phone, osVersion: "27.0" })).toBeUndefined();
      expect(matchRequest(worker(PHONES), { ...phone, osVersion: "19 - 25" })).toBeUndefined();
    });

    it("does not match a worker with no model of the class", () => {
      expect(matchRequest(worker(PHONES), { class: "watch", platform: "ios" })).toBeUndefined();
      expect(
        matchRequest(worker(PHONES), { class: "tablet", osVersion: "18.0", platform: "ios" }),
      ).toBeUndefined();
    });

    it("matches a request with neither model nor class as phone", () => {
      expect(matchRequest(worker(PHONES), { platform: "ios" })).toBeDefined();
      const tablets = worker({
        ...PHONES,
        modelClasses: { "iPad Pro": "tablet" } as const,
        models: ["iPad Pro"],
      });
      expect(matchRequest(tablets, { platform: "ios" })).toBeUndefined();
    });

    it("counts only runtimes with an image of the tag for a class request", () => {
      const tagged = worker({
        ...PHONES,
        images: [{ abi: "arm64-v8a", runtime: "18.0", tag: "x" }],
      });

      expect(matchRequest(tagged, { ...phone, imageTag: "x", osVersion: ">=18" })).toBeDefined();
      expect(matchRequest(tagged, { ...phone, imageTag: "x", osVersion: ">=26" })).toBeUndefined();
    });

    it("lists a class when any model of it is listed, whatever it pairs with", () => {
      expect(listsModel(worker(PHONES), { ...phone, osVersion: "99" })).toBe(true);
      expect(listsModel(worker(PHONES), { class: "watch", platform: "ios" })).toBe(false);
      expect(listsModel(worker(PHONES), { platform: "ios" })).toBe(true);
    });

    it("reads a request naming a baseline as the baseline's model, the class it also names dropped", () => {
      const held = {
        ...worker(PHONES),
        baselines: [
          {
            mode: "full" as const,
            model: "iPhone 17",
            name: "checkout",
            osVersion: "26.0",
            platform: "ios" as const,
            savedAt: "2026-11-02T13:10:00Z",
            version: 1,
          },
        ],
      };
      const request = { baseline: "checkout", class: "watch" as const, platform: "ios" as const };

      expect(listsModel(held, request)).toBe(true);
      expect(listsModel(worker(PHONES), request)).toBe(false);
    });

    it("matches no runtime for a string the OS grammar refuses", () => {
      expect(matchRequest(worker(PHONES), { ...phone, osVersion: "^18" })).toBeUndefined();
    });

    it("reads no inherited key as a class", () => {
      const view = worker({ ...PHONES, modelClasses: {} as const, models: ["constructor"] });

      expect(matchRequest(view, phone)).toBeUndefined();
    });
  });

  it("matches an exact model with a range when one of its paired runtimes is in it", () => {
    const view = worker({
      modelRuntimes: { "iPhone 17": ["18.0", "26.0"] },
      models: ["iPhone 17"],
      platform: "ios",
      runtimes: ["18.0", "26.0"],
    });
    const request = { model: "iPhone 17", platform: "ios" as const };

    expect(matchRequest(view, { ...request, osVersion: ">=26" })).toBe("iPhone 17");
    expect(matchRequest(view, { ...request, osVersion: ">26" })).toBeUndefined();
  });
});

describe("a level only an image tag can reach", () => {
  const specOf = (osVersion: string, imageTag?: string) =>
    ({
      model: "Pixel 9",
      osVersion,
      physical: false,
      platform: "android",
      ...(imageTag === undefined ? {} : { imageTag }),
    }) as const;
  const TAG_ONLY = {
    images: [
      { abi: "arm64-v8a", runtime: "35", tag: "google_apis" },
      { abi: "arm64-v8a", runtime: "36", tag: "aosp_atd" },
    ],
    modelRuntimes: { "Pixel 9": ["35", "36"] },
    models: ["Pixel 9"],
    platform: "android" as const,
    runtimes: ["35", "36"],
    tagOnlyRuntimes: { "Pixel 9": ["36"] },
  };
  const request = { model: "Pixel 9", platform: "android" as const };
  const host = { arch: "arm64", os: "darwin", osVersion: "15", tools: [] };
  const baseline = {
    mode: "full" as const,
    model: "Pixel 9",
    name: "checkout",
    osVersion: "36",
    platform: "android" as const,
    savedAt: "2026-11-02T13:10:00Z",
    version: 1,
  };

  it("matches an untagged request by the levels it can use, or by the worker's default tag", () => {
    const view = worker(TAG_ONLY);
    const { tagOnlyRuntimes: _none, ...unlisted } = TAG_ONLY;
    const onlyAtd = {
      ...TAG_ONLY,
      images: [{ abi: "arm64-v8a", runtime: "36", tag: "aosp_atd" }],
      modelRuntimes: { "Pixel 9": ["36"] },
      runtimes: ["36"],
    };
    const defaulted = { ...onlyAtd, defaultImageTag: "aosp_atd" };
    const otherCpu = { ...defaulted, images: [{ abi: "x86_64", runtime: "36", tag: "aosp_atd" }] };
    const hosted = (entry: typeof onlyAtd) => ({ ...worker(entry), host });

    expect(matchRequest(view, { ...request, osVersion: "35" })).toBe("Pixel 9");
    expect(matchRequest(view, { ...request, osVersion: "36" })).toBeUndefined();
    expect(matchRequest(view, request)).toBe("Pixel 9");
    expect(matchRequest(view, { ...request, imageTag: "aosp_atd", osVersion: "36" })).toBe(
      "Pixel 9",
    );
    expect(matchRequest(worker(unlisted), { ...request, osVersion: "36" })).toBe("Pixel 9");
    expect(matchRequest(hosted(onlyAtd), request)).toBeUndefined();
    expect(matchRequest(hosted(defaulted), request)).toBe("Pixel 9");
    expect(matchRequest(hosted(otherCpu), request)).toBeUndefined();
    expect(
      matchRequest(
        { ...view, baselines: [baseline] },
        { baseline: "checkout", platform: "android" },
      ),
    ).toBe("Pixel 9");

    const fitOf = (on: WorkerView) => {
      const fit = deviceFit(on, request);
      if (fit === undefined) throw new Error("expected the worker to serve the request");
      return fit;
    };
    expect(fitOf(view)(specOf("35"))).toBe(true);
    expect(fitOf(view)(specOf("36", "aosp_atd"))).toBe(false);
    expect(fitOf(hosted(defaulted))(specOf("36", "aosp_atd"))).toBe(true);
  });
});

describe("deviceFit: the runtime a model with no OS is expected to get", () => {
  const specOf = (platform: "android" | "ios", model: string, osVersion: string) =>
    ({ model, osVersion, physical: false, platform }) as const;

  it.each([
    ["android", "Pixel 9", ["35", "36"]],
    ["ios", "iPhone 17", ["18.0", "26.0"]],
  ] as const)(
    "expects the newest paired runtime on %s even when the default runtime is an older paired one",
    (platform, model, runtimes) => {
      const [older, newest] = runtimes;
      const view = worker({
        defaultRuntime: older,
        models: [model],
        platform,
        runtimes: [...runtimes],
      });

      const fit = deviceFit(view, { model, platform });

      expect(fit?.(specOf(platform, model, newest))).toBe(true);
      expect(fit?.(specOf(platform, model, older))).toBe(false);
    },
  );

  it.each([
    ["android", "Pixel 9", ["35", "36"], "37"],
    ["ios", "iPhone 17", ["18.0", "26.0"], "27.0"],
  ] as const)(
    "expects the newest paired runtime on %s when several are paired and the default is not one of them",
    (platform, model, runtimes, unpaired) => {
      const [older, newest] = runtimes;
      const view = worker({
        defaultRuntime: unpaired,
        modelRuntimes: { [model]: [...runtimes] },
        models: [model],
        platform,
        runtimes: [...runtimes, unpaired],
      });

      const fit = deviceFit(view, { model, platform });

      expect(fit?.(specOf(platform, model, newest))).toBe(true);
      expect(fit?.(specOf(platform, model, older))).toBe(false);
    },
  );

  it("expects the newest paired runtime that has an image of the tag, for a request naming a tag", () => {
    const view = worker({
      images: [
        { abi: "arm64-v8a", runtime: "34", tag: "google_apis" },
        { abi: "arm64-v8a", runtime: "35", tag: "google_apis" },
        { abi: "arm64-v8a", runtime: "36", tag: "google_apis_playstore" },
      ],
      models: ["Pixel 9"],
      platform: "android",
      runtimes: ["34", "35", "36"],
    });

    const fit = deviceFit(view, { imageTag: "google_apis", model: "Pixel 9", platform: "android" });

    expect(fit?.({ ...specOf("android", "Pixel 9", "35"), imageTag: "google_apis" })).toBe(true);
    expect(fit?.({ ...specOf("android", "Pixel 9", "34"), imageTag: "google_apis" })).toBe(false);
    expect(fit?.({ ...specOf("android", "Pixel 9", "36"), imageTag: "google_apis" })).toBe(false);
  });
});

describe("routing a bare Android level (#2489)", () => {
  const entry = (runtimes: string[]) => ({
    images: runtimes.map((runtime) => ({ abi: "arm64-v8a", runtime, tag: "aosp_atd" })),
    models: ["Pixel 9"],
    platform: "android" as const,
    runtimes,
  });
  const request = { imageTag: "aosp_atd", model: "Pixel 9", platform: "android" as const };
  const specOf = (osVersion: string) =>
    ({
      imageTag: "aosp_atd",
      model: "Pixel 9",
      osVersion,
      physical: false,
      platform: "android",
    }) as const;

  it("matches a bare level to its zero-minor runtime, literal first, and never to a distinct minor", () => {
    const zeroMinor = worker(entry(["37.0", "37.1"]));
    expect(matchRequest(zeroMinor, { ...request, osVersion: "37" })).toBe("Pixel 9");
    expect(matchRequest(worker(entry(["37.1"])), { ...request, osVersion: "37" })).toBeUndefined();
    expect(matchRequest(zeroMinor, { ...request, osVersion: "38" })).toBeUndefined();
    expect(
      matchRequest(worker(entry(["37.1.0"])), { ...request, osVersion: "37.1" }),
    ).toBeUndefined();

    const fit = deviceFit(zeroMinor, { ...request, osVersion: "37" });
    if (fit === undefined) throw new Error("expected the worker to serve the request");
    expect(fit(specOf("37.0"))).toBe(true);
    expect(fit(specOf("37.1"))).toBe(false);

    const both = deviceFit(worker(entry(["37", "37.0"])), { ...request, osVersion: "37" });
    if (both === undefined) throw new Error("expected the worker to serve the request");
    expect(both(specOf("37"))).toBe(true);
    expect(both(specOf("37.0"))).toBe(false);
  });

  it("leaves an iOS bare level exact", () => {
    const view = worker({ models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] });
    expect(
      matchRequest(view, { model: "iPhone 17", osVersion: "26", platform: "ios" }),
    ).toBeUndefined();
  });
});
