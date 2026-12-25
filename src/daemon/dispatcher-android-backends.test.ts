import { describe, expect, it } from "vitest";

import type { Driver } from "../driver-api/index.js";
import { RuntimeMissingError } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { androidPlatformOver } from "../drivers/android/testing.js";
import {
  createRedroidBackend,
  redroidModuleOver,
} from "../drivers/android/backends/redroid/index.js";
import { FakeClock } from "../ports/clock/index.js";
import type { ProcessResult, ProcessRunner } from "../ports/process/index.js";
import { FakeTcpProbe } from "../ports/tcp/index.js";
import { classifyError } from "./error-code.js";
import { buildDispatcher, session } from "./test-dispatcher.js";

describe("Dispatcher: android backends", () => {
  const admin = session({ principal: "operator", role: "admin" });
  const LEASE = { model: "Pixel 7", osVersion: "34", platform: "android" } as const;

  function android(
    backends: readonly (
      | string
      | {
          readonly id: string;
          readonly runtimes: readonly string[];
          readonly models?: readonly string[];
          readonly classes?: Readonly<Record<string, "phone" | "tablet">>;
          readonly tagOnly?: Readonly<Record<string, readonly string[]>>;
          readonly servesNothing?: true;
        }
      | { readonly id: string; readonly imageTags: false }
    )[],
  ): FakeDriver {
    return new FakeDriver({
      availableOsVersions: ["34"],
      backends: backends.map((backend) =>
        typeof backend === "string"
          ? { id: backend }
          : "imageTags" in backend
            ? backend
            : {
                availableOsVersions: backend.runtimes,
                id: backend.id,
                knownModels: backend.models ?? ["Pixel 7"],
                modelClasses: backend.classes ?? { "Pixel 7": "phone" },
                ...(backend.tagOnly === undefined ? {} : { tagOnlyRuntimes: backend.tagOnly }),
                ...(backend.servesNothing === undefined ? {} : { servesNothing: true }),
              },
      ),
      clock: new FakeClock(0),
      images: [{ abi: "arm64-v8a", runtime: "34", tag: "google_apis" }],
      knownModels: ["Pixel 7"],
      modelClasses: { "Pixel 7": "phone" },
      platform: "android",
    });
  }

  /** why: the fake names the OS level as the component whatever the model and whatever the tag; this one names a component per model, for a tagged request too, so a test sees which candidate the resolver asked and whether it asked at all. A tagged request is refused too, as a driver that names a component for one would. */
  function componentPerModel(driver: FakeDriver): FakeDriver {
    const resolveSpec = driver.resolveSpec.bind(driver);
    driver.resolveSpec = async (request) => {
      try {
        const resolved = await resolveSpec(request);
        if (request.imageTag !== undefined)
          throw new RuntimeMissingError(request.platform, request.osVersion ?? "default");
        return resolved;
      } catch (error: unknown) {
        if (error instanceof RuntimeMissingError) {
          throw new RuntimeMissingError(error.platform, request.osVersion ?? "default", {
            component: `image-${request.model}`,
          });
        }
        throw error;
      }
    };
    return driver;
  }

  async function redroidDriver(processRunner: ProcessRunner): Promise<Driver> {
    const clock = new FakeClock(0);
    const redroid = () =>
      Promise.resolve(
        createRedroidBackend({
          adb: "/sdk/adb",
          adbServerPort: 5038,
          baseEnv: {},
          bootTimeoutMs: 60_000,
          clock,
          docker: {},
          idGenerator: { generate: () => "dev1" },
          instanceId: "0123456789abcdef",
          processRunner,
          tcpProbe: new FakeTcpProbe(),
        }),
      );
    const { driver } = await androidPlatformOver({
      clock,
      listed: ["redroid"],
      modules: [redroidModuleOver(redroid)],
    });
    return driver;
  }

  function dockerRunner(imageAnswer: (call: number) => ProcessResult): ProcessRunner {
    let calls = 0;
    return {
      run: async (command, args): Promise<ProcessResult> => {
        if (command !== "docker" || args[0] !== "image") return { code: 0, stderr: "", stdout: "" };
        calls += 1;
        return imageAnswer(calls);
      },
      spawn: () => {
        throw new Error("no spawn in this test");
      },
      spawnStreaming: () => {
        throw new Error("no spawn in this test");
      },
    };
  }

  it("routes a virtual lease to the backend its requires names, else the first running backend in the operator's order", async () => {
    const rows = [
      { backends: ["avd", "fake"], requires: undefined, expected: "avd" },
      { backends: ["fake", "avd"], requires: undefined, expected: "fake" },
      { backends: ["avd", "fake"], requires: ["fake"], expected: "fake" },
      { backends: ["fake", "avd"], requires: ["avd"], expected: "avd" },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({ extraDrivers: [android(row.backends)] });
      const grant = await dispatcher.dispatch(
        "lease.request",
        {
          ...LEASE,
          requesterId: "a",
          ...(row.requires === undefined ? {} : { requires: [...row.requires] }),
        },
        session(),
      );

      expect(grant.device.spec.backend, JSON.stringify(row)).toBe(row.expected);
    }
  });

  it("walks the backends for a class or ranged request and never installs: the first candidate's RUNTIME_MISSING when none has the pairing, else the first backend that has it", async () => {
    const both = [
      { id: "fake", runtimes: ["34"] },
      { id: "avd", runtimes: ["34", "35"] },
    ] as const;
    const unknownFirst = [
      { id: "fake", runtimes: ["34"], models: ["Pixel 9"] },
      { id: "avd", runtimes: ["34"] },
    ] as const;
    const rows = [
      { backends: both, requires: ["fake"], osVersion: "35", refused: true },
      { backends: both, requires: undefined, osVersion: "36", refused: true },
      { backends: both, requires: undefined, osVersion: ">=35", backend: "avd", os: "35" },
      { backends: both, requires: undefined, osVersion: "34", backend: "fake", os: "34" },
      {
        backends: both,
        exact: { allowDownload: true, model: "Pixel 7", osVersion: "35" },
        osVersion: "35",
        backend: "avd",
        os: "35",
      },
      {
        backends: both,
        exact: { allowDownload: true, model: "Pixel 7", osVersion: "36" },
        osVersion: "36",
        refused: true,
        installed: 1,
      },
      {
        backends: both,
        exact: { allowDownload: false, model: "Pixel 7", osVersion: "36" },
        osVersion: "36",
        refused: true,
      },
      {
        backends: unknownFirst,
        exact: { allowDownload: false, model: "Pixel 7", osVersion: "36" },
        osVersion: "36",
        refused: true,
        component: "36",
      },
    ] as const;

    for (const row of rows) {
      const installs: unknown[] = [];
      const { dispatcher } = await buildDispatcher({
        components: {
          available: async () => [],
          claimProvision: () => () => undefined,
          inProgress: () => [],
          install: async (call) => {
            installs.push(call);
            return { outcome: "installed", version: "99" };
          },
          list: async () => [],
          remove: async () => {
            throw new Error("no removal in this test");
          },
        },
        engine: { modelPreferences: { android: { phone: ["Pixel 7"] } } },
        extraDrivers: [android(row.backends)],
      });
      const request =
        "exact" in row
          ? ({ ...row.exact, platform: "android", requesterId: "a" } as const)
          : ({
              class: "phone",
              osVersion: row.osVersion,
              platform: "android",
              requesterId: "a",
              ...(row.requires === undefined ? {} : { requires: [...row.requires] }),
            } as const);

      if ("refused" in row) {
        await expect(
          dispatcher.dispatch("lease.request", request, session()),
          JSON.stringify(row),
        ).rejects.toMatchObject({
          downloadable: "exact" in row,
          name: "RuntimeMissingError",
          ...("component" in row ? { component: row.component } : {}),
        });
      } else {
        const grant = await dispatcher.dispatch("lease.request", request, session());
        expect(grant.device.spec, JSON.stringify(row)).toMatchObject({
          backend: row.backend,
          osVersion: row.os,
        });
      }
      expect(installs, JSON.stringify(row)).toHaveLength("installed" in row ? row.installed : 0);
    }
  });

  it("goes on to the next backend when an untagged lease is one only an image tag could serve on the first, and answers with the first failure when none serves it", async () => {
    const phone = { "Pixel 9": "phone" } as const;
    const tagOnly = {
      classes: phone,
      id: "avd",
      models: ["Pixel 9"],
      runtimes: ["36"],
      tagOnly: { "Pixel 9": ["36"] },
    };
    const second = { classes: phone, id: "fake", models: ["Pixel 9"], runtimes: ["35"] };
    const stub = { ...second, runtimes: [], servesNothing: true } as const;
    const rows = [
      { backends: [tagOnly, second], granted: { backend: "fake", osVersion: "35" } },
      {
        backends: [
          { ...second, id: "avd" },
          { ...tagOnly, id: "fake" },
        ],
        granted: { backend: "avd", osVersion: "35" },
      },
      {
        backends: [tagOnly, { ...stub, id: "fake" }],
        message:
          "No installed system image fits Pixel 9: only automated test device images do; name one with --image-tag",
      },
      {
        backends: [
          { ...stub, id: "avd" },
          { ...tagOnly, id: "fake" },
        ],
        message: "Runtime missing for android unserved",
      },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({ extraDrivers: [android(row.backends)] });
      const request = dispatcher.dispatch(
        "lease.request",
        { model: "Pixel 9", platform: "android", requesterId: "a" },
        session(),
      );

      if ("granted" in row) {
        expect((await request).device.spec, JSON.stringify(row)).toMatchObject(row.granted);
      } else {
        await expect(request, JSON.stringify(row)).rejects.toMatchObject({
          downloadable: false,
          message: row.message,
          name: "RuntimeMissingError",
        });
      }
    }
  });

  it("routes a class request to the first backend that has a model of the class, refuses a model the backend named by requires does not know as UNKNOWN_MODEL, and gives the default image tag to the emulator only", async () => {
    const tablets = (first: string, second: string) =>
      [
        { id: first, runtimes: ["34"], models: ["Pad 1"], classes: { "Pad 1": "tablet" } },
        { id: second, runtimes: ["34"], models: ["Pad 1"], classes: { "Pad 1": "tablet" } },
      ] as const;
    const rows = [
      {
        name: "class tablet, emulator first",
        backends: tablets("avd", "fake"),
        request: { class: "tablet", osVersion: "34" },
        backend: "avd",
      },
      {
        name: "class tablet, the other backend first",
        backends: tablets("fake", "avd"),
        request: { class: "tablet", osVersion: "34" },
        backend: "fake",
      },
      {
        name: "a model the named backend does not know",
        backends: ["avd", "fake"],
        request: { model: "TV (1080p)", osVersion: "34", requires: ["fake"] },
        refused: "UNKNOWN_MODEL",
      },
      {
        name: "the default image tag, a tagless backend first",
        backends: [{ id: "fake", imageTags: false }, "avd"],
        request: LEASE,
        defaultImageTags: { android: "google_apis" },
        backend: "fake",
      },
      {
        name: "the default image tag, an emulator that has it",
        backends: ["avd", { id: "fake", imageTags: false }],
        request: LEASE,
        defaultImageTags: { android: "google_apis" },
        backend: "avd",
      },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({
        engine: {
          defaultImageTags: "defaultImageTags" in row ? row.defaultImageTags : {},
          modelPreferences: { android: { phone: ["Pixel 7"], tablet: ["Pad 1"] } },
        },
        extraDrivers: [android(row.backends)],
      });
      const request = dispatcher.dispatch(
        "lease.request",
        { platform: "android", requesterId: "a", ...row.request },
        session(),
      );

      if ("refused" in row) {
        const refusal = await request.catch((error: unknown) => error);
        expect(classifyError(refusal), row.name).toBe(row.refused);
      } else {
        expect((await request).device.spec.backend, row.name).toBe(row.backend);
      }
    }
  });

  it("refuses a plain virtual lease NO_DRIVER when the driver runs no backend, and serves one from a driver that has no backends at all", async () => {
    const none = await buildDispatcher({ extraDrivers: [android([])] });
    const refusal = await none.dispatcher
      .dispatch("lease.request", { ...LEASE, requesterId: "a" }, session())
      .catch((error: unknown) => error);
    expect(classifyError(refusal)).toBe("NO_DRIVER");

    const plain = await buildDispatcher({
      extraDrivers: [
        new FakeDriver({
          availableOsVersions: ["34"],
          clock: new FakeClock(0),
          knownModels: ["Pixel 7"],
          platform: "android",
        }),
      ],
    });
    const grant = await plain.dispatcher.dispatch(
      "lease.request",
      { ...LEASE, requesterId: "a" },
      session(),
    );
    expect(grant.device.spec.platform).toBe("android");
  });

  it("refuses a lease whose requires names two running backends as CAPABILITY_MISSING, and one naming a single running backend is served", async () => {
    const lease = async (requires: string[]) => {
      const { dispatcher } = await buildDispatcher({
        extraDrivers: [android(["avd", "fake"])],
        virtualTags: { android: ["lab"] },
      });
      return dispatcher.dispatch(
        "lease.request",
        { ...LEASE, requesterId: "a", requires },
        session(),
      );
    };

    expect((await lease(["fake"])).device.spec.backend, "one backend").toBe("fake");
    expect((await lease(["avd", "lab"])).device.spec.backend, "a backend and a tag").toBe("avd");
    await expect(lease(["avd", "fake"])).rejects.toMatchObject({
      code: "CAPABILITY_MISSING",
      message: "No one android backend here carries avd, fake",
    });
  });

  it("a configured tag equal to a backend id names that backend: it is listed while the backend runs, and left out and refused CAPABILITY_MISSING while it does not, and any other tag stays an ordinary tag", async () => {
    const known = ["avd", "fake", "redroid"];
    const rows = [
      {
        running: ["fake"],
        configured: ["fake"],
        tags: ["fake"],
        requires: "fake",
        backend: "fake",
      },
      { running: ["avd"], configured: ["redroid"], tags: ["avd"], requires: "redroid" },
      {
        running: ["avd", "fake"],
        configured: ["fake", "lab"],
        tags: ["fake", "lab", "avd"],
        requires: "lab",
        backend: "avd",
      },
      {
        running: ["avd"],
        configured: ["emulator"],
        tags: ["emulator", "avd"],
        requires: "emulator",
      },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({
        backendIds: known,
        extraDrivers: [android(row.running)],
        virtualTags: { android: [...row.configured] },
      });
      const { platforms } = await dispatcher.dispatch("catalog.get", {}, admin);
      expect(
        platforms.find((entry) => entry.platform === "android")?.virtualTags,
        JSON.stringify(row),
      ).toEqual([...row.tags]);

      const lease = dispatcher.dispatch(
        "lease.request",
        { ...LEASE, requesterId: "a", requires: [row.requires] },
        session(),
      );
      if ("backend" in row || row.requires === "emulator") {
        expect((await lease).device.spec.backend, JSON.stringify(row)).toBe(
          "backend" in row ? row.backend : "avd",
        );
      } else {
        await expect(lease, JSON.stringify(row)).rejects.toMatchObject({
          code: "CAPABILITY_MISSING",
        });
      }
    }
  });

  it("catalog.get lists the running backends' ids in the platform's virtualTags after the configured tags, each once", async () => {
    const rows = [
      { backends: ["avd"], configured: [], expected: ["avd"] },
      { backends: ["fake", "avd"], configured: [], expected: ["fake", "avd"] },
      { backends: ["avd", "fake"], configured: ["lab", "fake"], expected: ["lab", "fake", "avd"] },
      {
        backends: ["avd", "fake"],
        configured: ["a", "b", "c", "d", "e", "f", "g", "h"],
        expected: ["a", "b", "c", "d", "e", "f", "g", "h", "avd", "fake"],
      },
      { backends: [], configured: [], expected: undefined },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({
        extraDrivers: [android(row.backends)],
        virtualTags: { android: [...row.configured] },
      });
      const { platforms } = await dispatcher.dispatch("catalog.get", {}, admin);

      expect(
        platforms.find((entry) => entry.platform === "android")?.virtualTags,
        JSON.stringify(row),
      ).toEqual(row.expected === undefined ? undefined : [...row.expected]);
    }
  });

  it("leases a baseline from the backend that saved it, and refuses a requires naming another backend", async () => {
    const clock = new FakeClock(1_000);
    const platform = android(["avd", "fake"]);
    const { config, dispatcher, engine } = await buildDispatcher({
      clock,
      extraDrivers: [platform],
      virtualTags: { android: ["lab"] },
    });
    // why: a save and a copy wait on timers the fake clock only runs when it is stepped.
    const settle = async <Result>(pending: Promise<Result>): Promise<Result> => {
      let done = false;
      void pending.then(
        () => (done = true),
        () => (done = true),
      );
      for (let steps = 0; !done; steps += 1) {
        if (steps >= 500) throw new Error("the request is still waiting after 500 steps");
        clock.advance(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      return pending;
    };
    const saved = await settle(
      dispatcher.dispatch(
        "lease.request",
        { ...LEASE, requesterId: "saver", requires: ["fake"] },
        session(),
      ),
    );
    await settle(
      dispatcher.dispatch("baseline.save", { leaseId: saved.lease.id, name: "app" }, admin),
    );
    const fromBaseline = (requires?: readonly string[]) =>
      settle(
        dispatcher.dispatch(
          "lease.request",
          {
            baseline: "app",
            platform: "android",
            requesterId: `r-${String(requires)}`,
            ...(requires === undefined ? {} : { requires: [...requires] }),
          },
          session(),
        ),
      );

    expect((await fromBaseline()).device.spec.backend, "no requires").toBe("fake");
    expect((await fromBaseline(["fake"])).device.spec.backend, "requires fake").toBe("fake");
    expect((await fromBaseline(["fake", "lab"])).device.spec.backend, "fake and a tag").toBe(
      "fake",
    );
    await expect(fromBaseline(["avd"])).rejects.toMatchObject({
      code: "CAPABILITY_MISSING",
      message: "Baseline app was saved on fake; it cannot serve avd",
    });

    // why: the engine of the backend that saved the baseline goes away: the fake driver then lists only the others as running.
    Object.defineProperty(platform, "backends", { value: () => ["avd"] });
    await expect(fromBaseline(), "its backend is not running").rejects.toMatchObject({
      code: "CAPABILITY_MISSING",
      message: "This worker cannot serve fake",
    });
    await expect(fromBaseline(["fake"]), "requires its backend, not running").rejects.toMatchObject(
      { code: "CAPABILITY_MISSING", message: "This worker cannot serve fake" },
    );

    // why: ADR 0084 §2: with `android.virtualDevices` off the baseline's backend is not listed as running, and the refusal is still the phones-only one, never a missing backend.
    Object.assign(config.android, { virtualDevices: false });
    Object.defineProperty(engine.core.drivers, "virtualDevices", { value: () => false });
    const off = await fromBaseline().catch((error: unknown) => error);
    expect(classifyError(off), "virtualDevices off").toBe("UNKNOWN_MODEL");
    expect((off as Error).message).toContain("android.virtualDevices is false");
  });

  it("drops the backends that take no image tag before resolving a request that names one, refuses it as BAD_REQUEST when none is left, class requests included, and leaves an uninstalled tag on a backend that takes tags RUNTIME_MISSING", async () => {
    const tagless = { id: "fake", imageTags: false } as const;
    const rows = [
      { backends: [tagless, "avd"], requires: undefined, expected: "avd" },
      { backends: ["avd", tagless], requires: ["avd"], expected: "avd" },
      { backends: [tagless, "avd"], requires: ["fake"], dropped: "fake" },
      { backends: [tagless], requires: undefined, dropped: "fake" },
      { backends: [tagless, "avd"], requires: ["fake"], byClass: true, dropped: "fake" },
      { backends: [tagless, "avd"], requires: ["avd"], imageTag: "google_atd", missing: true },
    ] as const;

    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({
        engine: { modelPreferences: { android: { phone: ["Pixel 7"] } } },
        extraDrivers: [android(row.backends)],
      });
      const request = dispatcher.dispatch(
        "lease.request",
        {
          ...("byClass" in row ? { class: "phone", osVersion: "34", platform: "android" } : LEASE),
          imageTag: "imageTag" in row ? row.imageTag : "google_apis",
          requesterId: "a",
          ...(row.requires === undefined ? {} : { requires: [...row.requires] }),
        },
        session(),
      );

      if ("missing" in row) {
        await expect(request, JSON.stringify(row)).rejects.toMatchObject({
          name: "RuntimeMissingError",
        });
      } else if ("dropped" in row) {
        const refusal = await request.catch((error: unknown) => error);
        expect(classifyError(refusal), JSON.stringify(row)).toBe("BAD_REQUEST");
        expect((refusal as Error).message, JSON.stringify(row)).toBe(
          `android lease requests do not take an image tag on ${row.dropped}`,
        );
      } else {
        expect((await request).device.spec.backend, JSON.stringify(row)).toBe(row.expected);
      }
    }
  });

  it("refuses a Redroid lease whose image is missing with RUNTIME_MISSING naming redroid-<API level>, with a model and without one", async () => {
    const noImage = dockerRunner(() => ({
      code: 1,
      stderr: "Error response from daemon: No such image: x\n",
      stdout: "",
    }));
    const rows = [
      { level: "34", model: "Pixel 6" },
      { level: "31", model: "Pixel 6" },
      { level: "34", model: undefined },
      { level: "31", model: undefined },
    ] as const;

    const refusals = [];
    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({
        engine: { modelPreferences: { android: { phone: ["Pixel 6"] } } },
        extraDrivers: [await redroidDriver(noImage)],
      });
      const refusal = await dispatcher
        .dispatch(
          "lease.request",
          {
            noWait: true,
            osVersion: row.level,
            platform: "android",
            requesterId: "a",
            requires: ["redroid"],
            ...(row.model === undefined ? {} : { model: row.model }),
          },
          session(),
        )
        .catch((error: unknown) => error);
      refusals.push({ ...row, code: classifyError(refusal), message: (refusal as Error).message });
    }

    expect(refusals).toEqual(
      rows.map((row) => ({
        ...row,
        code: "RUNTIME_MISSING",
        message: expect.stringContaining(`redroid-${row.level}`),
      })),
    );
  });

  it("ends a class request's RUNTIME_MISSING with the install command of the component the first candidate that names one needs, only for an exact untagged version", async () => {
    const rows = [
      {
        request: { osVersion: "34" },
        message:
          "Runtime missing for android 34: install it with simlock component install android image-Pixel 7",
      },
      {
        request: { osVersion: "34", imageTag: "google_apis" },
        message: "Runtime missing for android 34",
      },
      { request: {}, message: "No installed android runtime fits class phone" },
    ] as const;

    const refusals = [];
    for (const row of rows) {
      const { dispatcher } = await buildDispatcher({
        engine: { modelPreferences: { android: { phone: ["Pixel 7", "Pixel 8"] } } },
        extraDrivers: [
          componentPerModel(
            android([
              {
                id: "avd",
                runtimes: [],
                models: ["Pixel 7", "Pixel 8"],
                classes: { "Pixel 7": "phone", "Pixel 8": "phone" },
              },
            ]),
          ),
        ],
      });
      const refusal = await dispatcher
        .dispatch(
          "lease.request",
          { class: "phone", noWait: true, platform: "android", requesterId: "a", ...row.request },
          session(),
        )
        .catch((error: unknown) => error);
      refusals.push({ code: classifyError(refusal), message: (refusal as Error).message });
    }

    expect(refusals).toEqual(
      rows.map((row) => ({ code: "RUNTIME_MISSING", message: row.message })),
    );
  });

  it("keeps a class request's own RUNTIME_MISSING when the Redroid engine cannot be read for the driver's answer", async () => {
    const noImage: ProcessResult = {
      code: 1,
      stderr: "Error response from daemon: No such image: x\n",
      stdout: "",
    };
    const request = {
      class: "phone",
      noWait: true,
      osVersion: "34",
      platform: "android",
      requesterId: "a",
      requires: ["redroid"],
    } as const;
    const refuse = async (runner: ProcessRunner): Promise<Error> => {
      const { dispatcher } = await buildDispatcher({
        engine: { modelPreferences: { android: { phone: ["Pixel 8"] } } },
        extraDrivers: [await redroidDriver(runner)],
      });
      return (await dispatcher
        .dispatch("lease.request", request, session())
        .catch((e: unknown) => e)) as Error;
    };
    let calls = 0;
    const counting = dockerRunner(() => {
      calls += 1;
      return noImage;
    });
    expect((await refuse(counting)).message, "engine answers").toContain("redroid-34");

    // why: the last image read of the same flow is the driver's own, after the listings: it is the one that fails.
    const unreadable = await refuse(
      dockerRunner((call) =>
        call < calls ? noImage : { code: 125, stderr: "engine down\n", stdout: "" },
      ),
    );
    expect(classifyError(unreadable)).toBe("RUNTIME_MISSING");
    expect(unreadable.message).toBe("Runtime missing for android 34");
  });
});
