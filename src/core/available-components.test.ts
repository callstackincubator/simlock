import { describe, expect, it } from "vitest";

import { DriverCrashError } from "../driver-api/index.js";
import { FakeDriver } from "../driver-api/testing.js";
import { FakeClock } from "../ports/clock/index.js";
import type { ComponentInstallerOptions } from "./component-installer.js";
import { createHarness, flush, gibibyte, ios } from "./test-component-installer.js";

const FOLDER = "/system/runtimes";
const known = (version: string, gibibytes: number) => ({
  bytes: gibibytes * gibibyte,
  estimated: false,
  version,
});

function offering(offer: ConstructorParameters<typeof FakeDriver>[0]["offer"], installBytes = 0) {
  return (clock: FakeClock) =>
    new FakeDriver({
      availableOsVersions: ["26.5"],
      clock,
      componentFootprint: { bytes: installBytes, path: FOLDER },
      ...(offer === undefined ? {} : { offer }),
      platform: "ios",
    });
}

describe("what can be installed now", () => {
  it("says of each version whether an install fits, by the byte an install itself is refused at, and that an installed one always does", async () => {
    const offer = offering({ components: [known("27.0", 8), known("26.5", 50)] }, 8 * gibibyte);
    const harness = await createHarness({
      drivers: (clock) => [offer(clock)],
      keepFreeBytes: 10 * gibibyte,
    });
    harness.filesystem.setDisk(FOLDER, "disk-1", 18 * gibibyte - 1);

    const [short] = await harness.installer.available({});
    expect(short).toEqual({
      disk: { freeBytes: 18 * gibibyte - 1, id: "disk-1", keepFreeBytes: 10 * gibibyte },
      notices: [],
      platform: "ios",
      versions: [
        {
          estimated: false,
          fits: false,
          installBytes: 8 * gibibyte,
          installed: false,
          version: "27.0",
        },
        {
          estimated: false,
          fits: true,
          installBytes: 50 * gibibyte,
          installed: true,
          version: "26.5",
        },
      ],
    });
    await expect(harness.installer.install(ios("27.0"))).rejects.toMatchObject({
      name: "InsufficientDiskSpaceError",
    });

    harness.filesystem.setDisk(FOLDER, "disk-1", 18 * gibibyte);
    const [enough] = await harness.installer.available({});
    expect(enough?.versions[0]).toMatchObject({ fits: true, version: "27.0" });
    await expect(harness.installer.install(ios("27.0"))).resolves.toMatchObject({
      outcome: "installed",
    });
    const [after] = await harness.installer.available({});
    expect(after?.versions[0]).toMatchObject({ installed: true, version: "27.0" });
  });

  it("takes what a running install still needs off the free space", async () => {
    const offer = offering({ components: [known("18.5", 8)] }, 8 * gibibyte);
    const harness = await createHarness({ drivers: (clock) => [offer(clock)] });
    harness.filesystem.setDisk(FOLDER, "disk-1", 15 * gibibyte);
    harness.ios.holdInstalls();
    void harness.installer.install(ios("27.0")).catch(() => undefined);
    await flush();

    const [answer] = await harness.installer.available({});

    expect(answer?.disk?.freeBytes).toBe(7 * gibibyte);
    expect(answer?.versions).toMatchObject([{ fits: false }]);
  });

  it("answers for the other platform when one driver fails, and says why", async () => {
    const harness = await createHarness({
      drivers: (clock) => [
        offering({ components: [known("27.0", 1)] })(clock),
        new FakeDriver({ clock, platform: "android" }),
      ],
    });
    const android = harness.drivers.find(({ platform }) => platform === "android");
    android?.failOn("availableComponents", 1, new DriverCrashError("the SDK folder is unreadable"));

    expect(await harness.installer.available({})).toMatchObject([
      { platform: "ios", versions: [{ version: "27.0" }] },
      {
        platform: "android",
        unavailable: { code: "failed", reason: "the SDK folder is unreadable" },
        versions: [],
      },
    ]);
  });

  it("answers for the other platform when one driver's list is longer or stranger than the answer may hold", async () => {
    for (const [name, components] of [
      ["too many", Array.from({ length: 101 }, (_, index) => known(`27.${index}`, 1))],
      ["a long version", [known("2".repeat(65), 1)]],
      ["no whole size", [known("27.0", 1.5 / gibibyte)]],
    ] as const) {
      const harness = await createHarness({
        drivers: (clock) => [
          offering({ components })(clock),
          new FakeDriver({
            clock,
            offer: { components: [known("36", 1)], notices: Array(9).fill("a notice") },
            platform: "android",
          }),
        ],
      });

      const answer = await harness.installer.available({});

      expect(answer, name).toMatchObject([
        { platform: "ios", unavailable: { code: "failed" }, versions: [] },
        { platform: "android", versions: [{ version: "36" }] },
      ]);
      expect(answer[1]?.notices).toHaveLength(8);
    }
  });

  it("cuts a notice and a reason with a tool's long error in it to 2000 characters, the most the answer may hold", async () => {
    const long = "x".repeat(5_000);
    for (const offer of [
      { components: [known("27.0", 1)], notices: [long] },
      { unavailable: { code: "failed", reason: long } },
    ] as const) {
      const harness = await createHarness({ drivers: (clock) => [offering(offer)(clock)] });
      const [answer] = await harness.installer.available({});
      expect(answer?.unavailable?.reason ?? answer?.notices[0]).toHaveLength(2_000);
    }
  });

  it("gives the room and the size an install by name is counted as when a list cannot be read, so a caller can still say if one fits", async () => {
    const offer = offering({
      byName: { bytes: 11 * gibibyte, path: FOLDER },
      unavailable: { code: "list-unreadable", reason: "no answer" },
    });
    const harness = await createHarness({
      drivers: (clock) => [offer(clock)],
      keepFreeBytes: 10 * gibibyte,
    });
    harness.filesystem.setDisk(FOLDER, "disk-1", 30 * gibibyte);

    expect(await harness.installer.available({})).toEqual([
      {
        disk: { freeBytes: 30 * gibibyte, id: "disk-1", keepFreeBytes: 10 * gibibyte },
        notices: [],
        platform: "ios",
        unavailable: {
          code: "list-unreadable",
          installBytes: 11 * gibibyte,
          reason: "no answer",
        },
        versions: [],
      },
    ]);
  });

  it("asks no driver when the caller refuses for all of them", async () => {
    const harness = await createHarness();
    const refusal = { code: "downloads-disabled", reason: "downloads are off" } as const;

    expect(await harness.installer.available({ refusal })).toEqual([
      { notices: [], platform: "ios", unavailable: refusal, versions: [] },
    ]);
    expect(harness.ios.calls).toEqual([]);
  });

  it.each<
    [
      string,
      Partial<ComponentInstallerOptions>,
      "ios" | "android" | undefined,
      { readonly code: string; readonly reason: string } | undefined,
    ]
  >([
    ["is left out when this machine never has it", {}, undefined, undefined],
    [
      "says so when it is asked for by name",
      {},
      "android",
      { code: "tools-missing", reason: "This machine cannot run android devices." },
    ],
    [
      "names the missing tool and how to install it",
      {
        prerequisiteChecks: [
          {
            check: async () => [
              {
                message: "No Android SDK found.",
                prerequisite: "android-sdk",
                remedy: "Install it.",
              },
            ],
            platform: "android",
          },
        ],
      },
      undefined,
      {
        code: "tools-missing",
        reason: expect.stringMatching(/^No Android SDK found\. Install it\. .*restart the daemon/),
      },
    ],
    [
      "says why its driver was refused at start",
      {
        driverRejections: [
          {
            event: "driver.adb-server-rejected",
            payload: { port: 5038, reason: "occupied" },
            platform: "android",
            reason: "occupied",
            summary: "Port 5038 is taken",
          },
        ],
      },
      undefined,
      {
        code: "failed",
        reason: expect.stringMatching(/^Port 5038 is taken\. .*restart the daemon/),
      },
    ],
    [
      "says it when its tools came after the start",
      { prerequisiteChecks: [{ check: async () => [], platform: "android" }] },
      undefined,
      {
        code: "failed",
        reason: expect.stringMatching(/^Its tools are all here, .*restart the daemon/),
      },
    ],
    [
      "points at doctor when its tools cannot be checked",
      {
        prerequisiteChecks: [
          { check: () => Promise.reject(new Error("no answer")), platform: "android" },
        ],
      },
      undefined,
      {
        code: "tools-missing",
        reason:
          "The android tools could not be checked. Run `simlock doctor` to see what is missing.",
      },
    ],
  ])("a platform with no driver %s", async (_name, installer, platform, unavailable) => {
    const harness = await createHarness({ installer });

    const answer = await harness.installer.available(platform === undefined ? {} : { platform });

    expect(answer.find((entry) => entry.platform === "android")).toEqual(
      unavailable === undefined
        ? undefined
        : {
            notices: [],
            platform: "android",
            unavailable,
            versions: [],
          },
    );
  });
});
