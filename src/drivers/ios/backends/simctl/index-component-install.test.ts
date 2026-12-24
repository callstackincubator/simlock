import { afterEach, expect, describe, it } from "vitest";
import { RuntimeMissingError, DriverCrashError } from "../../../../driver-api/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { FakePublishedListReader } from "../../../../ports/http/index.js";
import { iosDriverOver, type IosTestDriver } from "../../test-driver.js";
import { appleList, publishAppleList } from "../../test-published-runtimes.js";
import { memorySourceDatabase } from "../../testing.js";
import { deviceRoot, sourcesSetPath, simctl, instanceId } from "../../test-slim.js";
import {
  assetInfoPlist,
  IOS_RUNTIME_ASSET_ROOT,
  UNSCOPED_LEGACY_CALLS,
  createDriver,
  listFixture,
  listFixtureAfterDownload,
  listInvocation,
  pairingFixture,
  scopedRunners,
} from "../../test-index.js";

/**
 * why: The one global invariant, asserted over everything every test in this file recorded
 * rather than per call site: scoping is what makes ownership provable, so a spawn that
 * reached `xcrun` without `simctl --set <root>` in front of it would address the machine's
 * default device set (safety rule 8). Per-test argv equality proves today's calls are
 * scoped; only this proves the next one added is, whether or not it goes through
 * `#invokeSimctl`.
 */
afterEach(() => {
  for (const call of scopedRunners.splice(0).flatMap((runner) => runner.calls)) {
    // why: Not every spawn addresses a device: `xcodebuild -downloadPlatform` installs a runtime
    // and has no device set to point at. The invariant is about the calls that *do* -- a
    // `simctl` that reached the machine's default set is the leak this guards.
    if (call.command !== "xcrun" || call.args[0] !== "simctl") continue;
    if (UNSCOPED_LEGACY_CALLS.has(call.args.join(" "))) continue;
    expect(call.args.slice(0, 2)).toEqual(["simctl", "--set"]);
    expect([deviceRoot, sourcesSetPath]).toContain(call.args[2]);
  }
});

describe("iOS simulators", () => {
  describe("component install", () => {
    const runtimeListInvocation = simctl("runtime", "list", "-j");
    const imagesBefore = [
      { build: "22E238", id: "IMG-184", runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-4" },
      { build: "23F77", id: "IMG-265", runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-5" },
    ];
    const imagesAfter = [
      ...imagesBefore,
      { build: "22G86", id: "IMG-186", runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-6" },
    ];

    function listed(stdout: string) {
      return { match: listInvocation, result: { code: 0, stderr: "", stdout } };
    }

    function imagesListed(
      images: readonly {
        build: string;
        id: string;
        runtime: string;
        path?: string;
        sizeBytes?: number;
      }[],
    ) {
      const stdout = JSON.stringify(
        Object.fromEntries(
          images.map((image) => [
            image.id,
            {
              build: image.build,
              identifier: image.id,
              path: image.path,
              sizeBytes: image.sizeBytes,
              runtimeIdentifier: image.runtime,
              state: "Ready",
            },
          ]),
        ),
      );
      return { match: runtimeListInvocation, result: { code: 0, stderr: "", stdout } };
    }

    function driverReading(runner: ScriptedProcessRunner, publishedLists: FakePublishedListReader) {
      return createDriver(
        runner,
        new FakeClock(),
        new MemoryFilesystem(),
        undefined,
        undefined,
        undefined,
        { publishedLists },
      );
    }

    function xcodebuild(args: readonly string[], extra: object = {}) {
      return { match: { args: [...args], command: "xcodebuild" }, ...extra };
    }

    function install(
      driver: IosTestDriver,
      component: string,
      options: { onProgress?: (progress: unknown) => void; signal?: AbortSignal } = {},
    ) {
      return driver.installComponent(component, {
        onProgress: options.onProgress ?? (() => undefined),
        signal: options.signal ?? new AbortController().signal,
      });
    }

    it("installs an exact version with -buildVersion and no timeout of its own, verifies it in a fresh read, and reports it installed with its image and build", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"]),
        listed(listFixtureAfterDownload),
        imagesListed(imagesAfter),
      ]);
      const driver = await createDriver(runner);

      await expect(install(driver, "18.6")).resolves.toEqual({
        outcome: "installed",
        receipt: { build: "22G86", image: "IMG-186" },
        serves: { backend: "simctl", osVersion: "18.6" },
        version: "18.6",
      });
      const xcodebuildCall = runner.calls.find((call) => call.command === "xcodebuild");
      expect(xcodebuildCall?.options).toEqual({ lineEnd: "carriage-return-too" });
    });

    it("reports what an install kept: the download macOS keeps, once for a runtime that also shows an image inside it, and nothing when no download is seen", async () => {
      const cryptex =
        "/Library/Developer/CoreSimulator/Cryptex/Images/bundle/SimRuntimeBundle-N/Restore/r.dmg";
      const mounted = `${IOS_RUNTIME_ASSET_ROOT}/new.asset/AssetData/r.dmg`;
      for (const [name, image, download, keptBytes] of [
        ["mounted from the download", { path: mounted, sizeBytes: 40 }, "22G86", 50],
        ["an image inside the download", { path: cryptex, sizeBytes: 40 }, "22G86", 50],
        ["another build's download", { path: mounted, sizeBytes: 40 }, "22G87", undefined],
      ] as const) {
        const filesystem = new MemoryFilesystem();
        const bundle = `${IOS_RUNTIME_ASSET_ROOT}/new.asset`;
        await filesystem.mkdirp(`${bundle}/AssetData`);
        const plist = assetInfoPlist("18.6", download);
        await filesystem.writeFileAtomic(`${bundle}/Info.plist`, plist);
        await filesystem.writeFileAtomic(`${bundle}/AssetData/r.dmg`, "x".repeat(50));
        const runner = new ScriptedProcessRunner([
          listed(listFixture),
          imagesListed(imagesBefore),
          xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"]),
          listed(listFixtureAfterDownload),
          imagesListed([
            ...imagesBefore,
            { build: "22G86", id: "N", runtime: imagesAfter[2]?.runtime ?? "", ...image },
          ]),
        ]);
        const driver = await createDriver(runner, new FakeClock(), filesystem);

        expect((await install(driver, "18.6")).keptBytes, name).toBe(
          keptBytes === undefined ? undefined : keptBytes + plist.length,
        );
      }
    });

    it("reports already-installed when the runtime the installer leaves was there before it ran", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS"]),
        listed(listFixture),
        imagesListed(imagesBefore),
      ]);
      const driver = await createDriver(runner);

      await expect(install(driver, "latest")).resolves.toEqual({
        outcome: "already-installed",
        receipt: { build: "23F77", image: "IMG-265" },
        serves: { backend: "simctl", osVersion: "26.5" },
        version: "26.5",
      });
    });

    it("installs a bare major with -buildVersion <major> and reports the newest runtime of it", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18"]),
        listed(listFixtureAfterDownload),
        imagesListed(imagesAfter),
      ]);
      const driver = await createDriver(runner);

      await expect(install(driver, "18")).resolves.toMatchObject({
        outcome: "installed",
        version: "18.6",
      });
    });

    it("refuses a version below the download floor without running anything", async () => {
      const runner = new ScriptedProcessRunner([]);
      const driver = await createDriver(runner);

      const result = await install(driver, "13.0").catch((error: unknown) => error);

      expect(result).toBeInstanceOf(RuntimeMissingError);
      expect(result).toMatchObject({
        downloadable: false,
        message: expect.stringContaining("16.0"),
      });
      expect(runner.calls).toEqual([]);
    });

    it("fails when xcodebuild exits 0 but the runtime is still not installed", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"]),
        listed(listFixture),
        imagesListed(imagesBefore),
      ]);
      const driver = await createDriver(runner);

      const result = await install(driver, "18.6").catch((error: unknown) => error);

      expect(result).toBeInstanceOf(DriverCrashError);
      expect((result as Error).message).toContain("iOS 18.6 is still not installed");
    });

    it("fails with xcodebuild's own output when it exits non-zero", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"], {
          result: { code: 1, stderr: "no network\n", stdout: "" },
        }),
      ]);
      const driver = await createDriver(runner);

      const result = await install(driver, "18.6").catch((error: unknown) => error);

      expect(result).toBeInstanceOf(DriverCrashError);
      expect((result as Error).message).toBe(
        "xcodebuild -downloadPlatform iOS -buildVersion 18.6 failed: no network",
      );
    });

    it("fails with a non-downloadable RuntimeMissingError that says how to add the version by hand when Xcode does not offer it", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"], {
          result: { code: 70, stderr: "iOS 18.6 is not available for download.", stdout: "" },
        }),
      ]);
      const driver = await createDriver(runner);

      const result = await install(driver, "18.6").catch((error: unknown) => error);

      expect(result).toBeInstanceOf(RuntimeMissingError);
      expect(result).toMatchObject({
        downloadable: false,
        message: expect.stringMatching(
          /^This Mac's Xcode does not offer iOS 18\.6 for download; .*xcrun simctl runtime add/,
        ),
      });
    });

    it("reports each percentage xcodebuild prints as progress, and nothing for a line without one", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"], {
          stdoutLines: [
            "Downloading iOS 18.6 Simulator (22G86): 12.5% (1 GB of 8 GB)",
            "Verifying download",
            "Downloading iOS 18.6 Simulator (22G86): 100.0% (8 GB of 8 GB)",
          ],
        }),
        listed(listFixtureAfterDownload),
        imagesListed(imagesAfter),
      ]);
      const driver = await createDriver(runner);
      const progress: unknown[] = [];

      await install(driver, "18.6", { onProgress: (report) => progress.push(report) });

      expect(progress).toEqual([
        { percent: 12.5, stage: "downloading" },
        { percent: 100, stage: "downloading" },
      ]);
    });

    it("ends xcodebuild when the signal fires, and fails the install", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"], { hangs: true }),
      ]);
      const driver = await createDriver(runner);
      const controller = new AbortController();

      let error: unknown;
      void install(driver, "18.6", { signal: controller.signal }).catch((caught: unknown) => {
        error = caught;
      });
      for (let tick = 0; tick < 50 && runner.handles.length < 3; tick += 1) {
        await Promise.resolve();
      }
      expect(runner.handles).toHaveLength(3);
      controller.abort();
      for (let tick = 0; tick < 50 && error === undefined; tick += 1) {
        await Promise.resolve();
      }

      // why: Settled within a few microtasks of the signal: the kill ended it, not a timer.
      expect(error).toBeInstanceOf(DriverCrashError);
      expect((error as Error).message).toContain("was ended before it finished");
    });

    it.each([
      [
        "an exact version",
        { physical: false, model: "iPhone 7", osVersion: "13.0", platform: "ios" as const },
        "13.0",
      ],
      ["no version", { model: "iPhone 7", platform: "ios" as const }, "15"],
    ])(
      "reports a missing runtime below the download floor as not downloadable, for %s",
      async (_case, request, named) => {
        const runner = new ScriptedProcessRunner([listed(pairingFixture)]);
        const driver = await createDriver(runner);

        const result = await driver.resolveSpec(request).catch((error: unknown) => error);

        expect(result).toBeInstanceOf(RuntimeMissingError);
        expect(result).toMatchObject({
          component: undefined,
          downloadable: false,
          message: expect.stringContaining(`iOS ${named} predates`),
        });
      },
    );

    // why: #2585: no recording holds a failed `xcodebuild -downloadPlatform`, so its output is typed, in the three endings a process's output can have here.
    it.each([
      ["ends with no stop", { stderr: "no such build", stdout: "" }, "failed: no such build. Pass"],
      [
        "ends with a period",
        { stderr: "The operation couldn't be completed.", stdout: "" },
        "failed: The operation couldn't be completed. Pass",
      ],
      [
        "ends with a newline, on stdout",
        { stderr: "", stdout: "no such build\n" },
        "failed: no such build. Pass",
      ],
    ])(
      "tells the requester to name an exact release when the download of a bare major fails, with one period between xcodebuild's output and the advice when the output %s",
      async (_case, output, join) => {
        const runner = new ScriptedProcessRunner([
          listed(listFixture),
          imagesListed(imagesBefore),
          xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18"], {
            result: { code: 1, ...output },
          }),
        ]);
        const driver = await createDriver(runner);

        const result = await install(driver, "18").catch((error: unknown) => error);

        expect(result).toBeInstanceOf(DriverCrashError);
        expect((result as Error).message).toBe(
          `Could not download a default iOS runtime (tried 18): xcodebuild -downloadPlatform iOS -buildVersion 18 ${join} --os <version> to request an exact release.`,
        );
      },
    );

    it("names the image whose build matches the runtime's when two images provide one runtime identifier", async () => {
      const twoBuilds = JSON.stringify({
        devicetypes: (JSON.parse(listFixture) as { devicetypes: unknown }).devicetypes,
        runtimes: [
          {
            buildversion: "23F79",
            identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
            isAvailable: true,
            name: "iOS 26.5",
            supportedDeviceTypes: [],
            version: "26.5",
          },
        ],
      });
      const runner = new ScriptedProcessRunner([
        listed(twoBuilds),
        imagesListed([
          { build: "23F77", id: "IMG-OLD", runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-5" },
          { build: "23F79", id: "IMG-NEW", runtime: "com.apple.CoreSimulator.SimRuntime.iOS-26-5" },
        ]),
      ]);
      const driver = await createDriver(runner);

      await expect(driver.findComponent("26.5")).resolves.toEqual({
        receipt: { build: "23F79", image: "IMG-NEW" },
        serves: { backend: "simctl", osVersion: "26.5" },
        version: "26.5",
      });
    });

    it("kills xcodebuild with SIGKILL when it ignores the SIGTERM its signal sent", async () => {
      const clock = new FakeClock();
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"], {
          hangs: true,
          ignoresSigterm: true,
        }),
      ]);
      const driver = await createDriver(runner, clock);
      const controller = new AbortController();

      let error: unknown;
      void install(driver, "18.6", { signal: controller.signal }).catch((caught: unknown) => {
        error = caught;
      });
      for (let tick = 0; tick < 50 && runner.handles.length < 3; tick += 1) {
        await Promise.resolve();
      }
      controller.abort();
      for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
      expect(error).toBeUndefined();

      clock.advance(10_000);
      for (let tick = 0; tick < 50 && error === undefined; tick += 1) {
        await Promise.resolve();
      }
      expect(error).toBeInstanceOf(DriverCrashError);
    });

    it("finds an installed version with its receipt, and nothing for a missing version, with no command but simctl", async () => {
      const runner = new ScriptedProcessRunner([
        listed(listFixture),
        imagesListed(imagesBefore),
        listed(listFixture),
        imagesListed(imagesBefore),
        listed(listFixture),
        imagesListed(imagesBefore),
        listed(listFixture),
        imagesListed(imagesBefore),
      ]);
      const driver = await createDriver(runner);

      await expect(driver.findComponent("26.5")).resolves.toEqual({
        receipt: { build: "23F77", image: "IMG-265" },
        serves: { backend: "simctl", osVersion: "26.5" },
        version: "26.5",
      });
      await expect(driver.findComponent("18.6")).resolves.toBeUndefined();
      expect(runner.calls.map((call) => call.command)).not.toContain("xcodebuild");
    });

    it("finds latest installed when a runtime of the installed SDK's version is there, a patch of it too, and reads no list for it", async () => {
      for (const [sdkVersion, there, version] of [
        ["26.5\n", "26.5", "26.5"],
        ["26.5\n", "26.5.1", "26.5.1"],
        ["26.4\n", "26.5", undefined],
        ["26.6\n", "26.5", undefined],
        ["not a version\n", "26.5", undefined],
      ] as const) {
        const publishedLists = new FakePublishedListReader();
        const runner = new ScriptedProcessRunner([
          listed(listFixture.replaceAll('"26.5"', JSON.stringify(there))),
          imagesListed(imagesBefore),
          xcodebuild(["-version", "-sdk", "iphonesimulator", "SDKVersion"], {
            result: { code: 0, stderr: "", stdout: sdkVersion },
          }),
        ]);
        const driver = await driverReading(runner, publishedLists);

        expect((await driver.findComponent("latest"))?.version, `${sdkVersion}${there}`).toBe(
          version,
        );
        expect(publishedLists.requests).toEqual([]);
      }
    });

    it("finds a bare major installed when its newest listed release is there, or any release of it when no list names one, and reads no list when none is", async () => {
      for (const [name, component, list, version, reads] of [
        ["the newest", "26", ["26.4", "26.5", "27.0"], "26.5", 1],
        ["an older one", "26", ["26.5", "26.10"], undefined, 1],
        ["no list", "26", undefined, "26.5", 1],
        ["a list without the major", "26", ["27.0"], "26.5", 1],
        ["none of the major", "19", ["19.0"], undefined, 0],
      ] as const) {
        const publishedLists = new FakePublishedListReader();
        if (list !== undefined) publishAppleList(publishedLists);
        const rows = (list ?? []).map((listedVersion) => ({ version: listedVersion }));
        const runner = new ScriptedProcessRunner([
          listed(listFixture),
          imagesListed(imagesBefore),
          {
            match: { args: ["-convert", "json", "-o", "-", "-"], command: "/usr/bin/plutil" },
            result: { code: 0, stderr: "", stdout: appleList(rows) },
          },
        ]);
        const driver = await driverReading(runner, publishedLists);

        expect((await driver.findComponent(component))?.version, name).toBe(version);
        expect(publishedLists.requests, name).toHaveLength(reads);
      }
    });

    it("states the size in Apple's list, on the disk macOS keeps runtimes on, as the footprint of one install", async () => {
      const publishedLists = new FakePublishedListReader();
      publishAppleList(publishedLists);
      const driver = await iosDriverOver({
        database: await memorySourceDatabase(),
        clock: new FakeClock(),
        driverConfig: { deviceRoot },
        filesystem: new MemoryFilesystem(),
        idGenerator: { generate: () => "device-1" },
        instanceId,
        processRunner: new ScriptedProcessRunner([
          {
            match: { args: ["-convert", "json", "-o", "-", "-"], command: "/usr/bin/plutil" },
            result: { code: 0, stderr: "", stdout: appleList([{ version: "18.5" }]) },
          },
        ]),
        publishedLists,
        simlockHome: "/home/.simlock",
      });
      expect(publishedLists.requests).toEqual([]);

      await expect(
        driver.componentFootprint("18.5", { signal: new AbortController().signal }),
      ).resolves.toEqual({
        bytes: 8 * 1024 ** 3,
        estimated: false,
        path: "/System/Library/AssetsV2/com_apple_MobileAsset_iOSSimulatorRuntime",
      });
    });

    const sdkVersion = (stdout: string, code = 0) =>
      xcodebuild(["-version", "-sdk", "iphonesimulator", "SDKVersion"], {
        result: { code, stderr: code === 0 ? "" : "no developer directory", stdout },
      });
    const appleRows = (rows: Parameters<typeof appleList>[0]) => ({
      match: { args: ["-convert", "json", "-o", "-", "-"], command: "/usr/bin/plutil" },
      result: { code: 0, stderr: "", stdout: appleList(rows) },
    });
    const offerOf = (driver: IosTestDriver) =>
      driver.availableComponents({ signal: new AbortController().signal });

    it("offers the releases Xcode downloads here, newest first, with Apple's size and which are installed, and shows one as installed once its version was installed", async () => {
      const publishedLists = new FakePublishedListReader();
      publishAppleList(publishedLists);
      const gibibyte = 1024 ** 3;
      const runner = new ScriptedProcessRunner([
        sdkVersion("26.5\n"),
        appleRows([
          { fileSize: 7 * gibibyte, version: "18.4" },
          { version: "17.5", downloadMethod: "" },
          { fileSize: 9 * gibibyte, version: "26.5" },
          { version: "26.4", name: "iOS 26.4 beta 3 Simulator Runtime" },
          { version: "27.0" },
          { fileSize: 8 * gibibyte, version: "18.6" },
        ]),
        listed(listFixture),
        listed(listFixture),
        imagesListed(imagesBefore),
        xcodebuild(["-downloadPlatform", "iOS", "-buildVersion", "18.6"]),
        listed(listFixtureAfterDownload),
        imagesListed(imagesAfter),
        sdkVersion("26.5\n"),
        listed(listFixtureAfterDownload),
      ]);
      const driver = await driverReading(runner, publishedLists);

      const offer = await offerOf(driver);
      expect(offer).toEqual({
        components: [
          { bytes: 9 * gibibyte, estimated: false, installed: true, version: "26.5" },
          { bytes: 8 * gibibyte, estimated: false, installed: false, version: "18.6" },
          { bytes: 7 * gibibyte, estimated: false, installed: true, version: "18.4" },
        ],
        notices: [
          "This list has no iOS versions older than 18.4. Look for one on Apple's developer site, https://developer.apple.com/download/all/. From iOS 16.0 on it is a disk image: add it with `xcrun simctl runtime add <file>`. Some need an older Xcode or macOS.",
        ],
        path: IOS_RUNTIME_ASSET_ROOT,
      });

      await install(driver, "18.6");
      expect(await offerOf(driver)).toMatchObject({
        components: [
          { version: "26.5" },
          { installed: true, version: "18.6" },
          { version: "18.4" },
        ],
      });
    });

    it("says of the versions older than its list that this Xcode does not download them, from Xcode 27 on", async () => {
      const publishedLists = new FakePublishedListReader();
      publishAppleList(publishedLists);
      const driver = await driverReading(
        new ScriptedProcessRunner([
          sdkVersion("27.3\n"),
          appleRows([{ version: "26.0" }, { architectures: undefined, version: "18.6" }]),
          listed(listFixture),
        ]),
        publishedLists,
      );

      expect(await offerOf(driver)).toMatchObject({
        components: [{ version: "26.0" }],
        notices: [
          expect.stringMatching(/^This Xcode does not download iOS versions older than 26\.0\. /),
        ],
      });
    });

    it("offers only the newest version, with an estimate and why, when Apple's list cannot be read: latest until it is installed, then its own version", async () => {
      for (const [sdk, row] of [
        ["26.6", { installed: false, version: "latest" }],
        ["26.5", { installed: true, version: "26.5" }],
      ] as const) {
        const driver = await driverReading(
          new ScriptedProcessRunner([sdkVersion(`${sdk}\n`), listed(listFixture)]),
          new FakePublishedListReader(),
        );

        expect(await offerOf(driver)).toMatchObject({
          components: [{ ...row, bytes: 10 * 1024 ** 3, estimated: true }],
          notices: [
            expect.stringMatching(
              /^Apple's list could not be read \(no answer scripted.*Another version may still install by its number\.$/,
            ),
            expect.stringContaining("xcrun simctl runtime add <file>"),
          ],
        });
      }
    });

    it("offers nothing and says why when Xcode names no iOS version, or Apple lists none for this Mac", async () => {
      const publishedLists = new FakePublishedListReader();
      publishAppleList(publishedLists);
      for (const [expectations, code] of [
        [[sdkVersion("", 1), appleRows([{ version: "26.5" }])], "tools-missing"],
        [[sdkVersion("26.5\n"), appleRows([{ version: "27.0" }])], "nothing-listed"],
      ] as const) {
        const driver = await driverReading(
          new ScriptedProcessRunner([...expectations]),
          publishedLists,
        );
        expect(await offerOf(driver)).toMatchObject({ unavailable: { code } });
      }
    });
  });
});
