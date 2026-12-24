import { describe, expect, it } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { FakePublishedListReader } from "../../ports/http/index.js";
import {
  type ScriptedProcessExpectation,
  ScriptedProcessRunner,
} from "../../ports/process/testing.js";
import { IOS_RUNTIME_LIST_URL, PublishedRuntimes } from "./published-runtimes.js";
import { APPLE_ROWS, appleList } from "./test-published-runtimes.js";

const gibibyte = 1024 ** 3;
const DAY_MS = 24 * 60 * 60_000;
const ESTIMATE = { bytes: 10 * gibibyte, estimated: true };
const never = new AbortController().signal;
const turn = () => new Promise((resolve) => setImmediate(resolve));

function converted(stdout: string, code = 0): ScriptedProcessExpectation {
  return {
    match: { args: ["-convert", "json", "-o", "-", "-"], command: "/usr/bin/plutil" },
    result: { code, stderr: "", stdout },
  };
}

function sdk(stdout: string): ScriptedProcessExpectation {
  return {
    match: {
      args: ["-version", "-sdk", "iphonesimulator", "SDKVersion"],
      command: "xcodebuild",
    },
    result: { code: 0, stderr: "", stdout },
  };
}

function answers(command: string, args: string[], stdout: string): ScriptedProcessExpectation {
  return { match: { args, command }, result: { code: 0, stderr: "", stdout } };
}

function runtimes(expectations: readonly ScriptedProcessExpectation[], hostArch = "arm64") {
  const clock = new FakeClock();
  const reader = new FakePublishedListReader();
  reader.lists.set(IOS_RUNTIME_LIST_URL, { body: "<plist/>", etag: '"one"' });
  const runner = new ScriptedProcessRunner(expectations);
  const published = new PublishedRuntimes({
    clock,
    hostArch,
    logger: undefined,
    processRunner: runner,
    reader,
  });
  return { clock, published, reader, runner };
}

// why: which row answers for a component, and which rows are left out, has many cases and no other way in than the vendor's own server.
describe("PublishedRuntimes", () => {
  it("answers a version's size, the larger of its two downloads, the largest of a bare major, and for latest the newest the installed SDK runs", async () => {
    const list = appleList([
      { fileSize: 8 * gibibyte, version: "26.5" },
      { fileSize: 9 * gibibyte, version: "26.5" },
      { fileSize: 7 * gibibyte, version: "26.4.1" },
      { fileSize: 6 * gibibyte, version: "27.2" },
      { fileSize: 5 * gibibyte, version: "27.3" },
    ]);
    const { published } = runtimes([converted(list), sdk("27.2\n")]);

    for (const [component, size] of [
      ["26.5", 9],
      ["26.4.1", 7],
      ["26", 9],
      ["latest", 6],
    ] as const) {
      expect(await published.installBytes(component, never), component).toEqual({
        bytes: size * gibibyte,
        estimated: false,
      });
    }
  });

  it("sizes latest by a patch of the installed SDK's version when Apple lists one", async () => {
    const list = appleList([
      { fileSize: 9 * gibibyte, version: "26.4.1" },
      { fileSize: 7 * gibibyte, version: "26.3.1" },
      { fileSize: 6 * gibibyte, version: "26.5" },
    ]);
    const { published } = runtimes([sdk("26.4\n"), converted(list)]);

    expect((await published.installBytes("latest", never)).bytes).toBe(9 * gibibyte);
  });

  it("leaves out a row whose version, size, name, platform or download is not as expected, and keeps the good row beside it", async () => {
    const good = { version: "18.5" };
    for (const [name, bad] of Object.entries({
      "a beta": { name: "iOS 18.4 beta 2 Simulator Runtime", version: "18.4" },
      "a release candidate": {
        name: "iOS 18.4 Release Candidate Simulator Runtime",
        version: "18.4",
      },
      "a size below zero": { fileSize: -1, version: "18.4" },
      "a size of a petabyte": { fileSize: 9e15, version: "18.4" },
      "a size in words": { fileSize: "big", version: "18.4" },
      "another platform": { platform: "com.apple.platform.watchos", version: "18.4" },
      "only on the developer site": { downloadMethod: "", version: "18.4" },
    })) {
      const accepted = runtimes([converted(appleList([good, { version: "18.4" }]))]);
      expect((await accepted.published.installBytes("18.4", never)).estimated).toBe(false);
      const { published } = runtimes([converted(appleList([good, bad]))]);
      expect(await published.installBytes("18.4", never), name).toEqual(ESTIMATE);
      expect((await published.installBytes("18.5", never)).estimated, name).toBe(false);
    }
  });

  it("runs only the versions that name its CPU", async () => {
    const list = appleList([
      { architectures: undefined, version: "18.5" },
      { architectures: ["arm64"], version: "27.0" },
      { architectures: ["x86_64"], version: "26.0" },
      { architectures: ["arm64", "x86_64"], version: "26.5" },
    ]);
    for (const [arch, versions] of [
      ["arm64", ["27.0", "26.5"]],
      ["x64", ["26.5", "26.0"]],
    ] as const) {
      const { published } = runtimes([sdk("27.0\n"), converted(list)], arch);
      const answer = await published.runnable(never);
      expect("runtimes" in answer && answer.runtimes.map(({ version }) => version), arch).toEqual(
        versions,
      );
    }
  });

  it("offers Apple's own rows that name no architecture, iOS 18, to Xcode 16 and 26, and not to Xcode 27, which refuses them, and knows their size on each", async () => {
    for (const [sdkVersion, versions] of [
      ["18.5", ["18.5"]],
      ["26.5", ["26.0", "18.6", "18.5"]],
      ["27.0", ["26.0"]],
      ["27.3", ["26.0"]],
    ] as const) {
      const { published } = runtimes([sdk(`${sdkVersion}\n`), converted(APPLE_ROWS)]);
      const answer = await published.runnable(never);
      expect(
        "runtimes" in answer && answer.runtimes.map(({ version }) => version),
        sdkVersion,
      ).toEqual(versions);
      expect(await published.installBytes("18.5", never), sdkVersion).toEqual({
        bytes: 8_858_598_681,
        estimated: false,
      });
    }
  });

  it("sizes a version with two images as the arm64 one on Apple silicon from Xcode 27 on, else as the larger, the same in the list and before an install", async () => {
    const arm64 = 7_986_028_446;
    const universal = 10_066_611_438;
    for (const [arch, sdkOutput, bytes] of [
      ["arm64", "27.3\n", arm64],
      ["arm64", "26.5\n", universal],
      ["x64", "27.3\n", universal],
    ] as const) {
      const name = `${arch} ${sdkOutput}`;
      const { published } = runtimes(
        [sdk(sdkOutput), converted(APPLE_ROWS), sdk(sdkOutput), sdk(sdkOutput), sdk(sdkOutput)],
        arch,
      );
      expect(await published.runnable(never), name).toMatchObject({
        runtimes: expect.arrayContaining([{ bytes, version: "26.0" }]),
      });
      for (const component of ["26.0", "26", "latest"]) {
        expect(await published.installBytes(component, never), `${name} ${component}`).toEqual({
          bytes,
          estimated: false,
        });
      }
    }
    const { published } = runtimes([converted(APPLE_ROWS), sdk("no SDK\n")]);
    expect((await published.installBytes("26.0", never)).bytes).toBe(universal);
  });

  it("leaves out a version for another Xcode or macOS, or whose need cannot be checked, and keeps those whose range holds this machine's", async () => {
    const needing = (version: string, hostRequirements: Record<string, string>) => ({
      hostRequirements,
      version,
    });
    const list = appleList([
      { version: "18.0" },
      needing("18.1", { minXcodeVersion: "26.4" }),
      needing("18.2", { minXcodeVersion: "26.5" }),
      needing("18.3", { maxXcodeVersion: "26.3" }),
      needing("18.4", { minHostVersion: "15.6", maxHostVersion: "26.10" }),
      needing("18.5", { maxHostVersion: "15.9" }),
    ]);
    for (const [name, xcode, versions] of [
      ["both known", "Xcode 26.4.0\nBuild version 17E1\n", ["18.4", "18.1", "18.0"]],
      ["no Xcode version", "?", ["18.4", "18.0"]],
    ] as const) {
      const { published } = runtimes([
        sdk("26.4\n"),
        converted(list),
        answers("xcodebuild", ["-version"], xcode),
        answers("sw_vers", ["-productVersion"], "26.9\n"),
      ]);
      const answer = await published.runnable(never);
      expect("runtimes" in answer && answer.runtimes.map(({ version }) => version), name).toEqual(
        versions,
      );
    }
  });

  it("lists the 100 newest of more versions", async () => {
    const versions = Array.from({ length: 101 }, (_, index) => `18.${index}`);
    const list = appleList(versions.map((version) => ({ version })));
    const { published } = runtimes([sdk("27.0\n"), converted(list)]);

    const answer = await published.runnable(never);

    expect("runtimes" in answer && answer.runtimes.map(({ version }) => version)).toEqual(
      versions.slice(1).toReversed(),
    );
  });

  it("puts no text of the list in a command", async () => {
    const hostile = "18.5; rm -rf ~";
    const { published, runner } = runtimes([
      converted(appleList([{ version: hostile }, { version: "18.5" }])),
      sdk("27.2\n"),
    ]);

    expect(await published.installBytes(hostile, never)).toEqual(ESTIMATE);
    expect((await published.installBytes("latest", never)).estimated).toBe(false);
    expect(runner.calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      "/usr/bin/plutil -convert json -o - -",
      "xcodebuild -version -sdk iphonesimulator SDKVersion",
    ]);
  });

  it("answers the estimate for a list that is missing, no property list, no JSON or of another shape, and for an SDK that names no version", async () => {
    const good = appleList([{ version: "18.5" }]);
    for (const [name, component, expectations] of [
      ["no property list", "18.5", [converted("", 1)]],
      ["cut off", "18.5", [converted(good.slice(0, 60))]],
      ["another shape", "18.5", [converted('{"something":["else"]}')]],
      ["no usable row", "18.5", [converted(appleList([{ version: "x" }]))]],
      ["a version it does not have", "19.9", [converted(good)]],
      ["no SDK version", "latest", [converted(good), sdk("no SDK\n")]],
    ] as const) {
      const { published } = runtimes(expectations);
      expect(await published.installBytes(component, never), name).toEqual(ESTIMATE);
    }
    const unreachable = runtimes([]);
    unreachable.reader.lists.clear();
    expect(await unreachable.published.installBytes("18.5", never)).toEqual(ESTIMATE);
  });

  it("answers the estimate after 10 seconds for a silent server, and at once when the caller ends the read", async () => {
    const { clock, published, reader } = runtimes([]);
    reader.lists.set(IOS_RUNTIME_LIST_URL, "silent");
    let answered = false;
    const reading = published.installBytes("18.5", never).finally(() => (answered = true));

    clock.advance(9_999);
    await turn();
    expect(answered).toBe(false);
    clock.advance(1);
    await turn();
    expect(await reading).toEqual(ESTIMATE);

    const caller = new AbortController();
    const ended = published.installBytes("18.5", caller.signal);
    caller.abort();
    expect(await ended).toEqual(ESTIMATE);
  });

  it("keeps a list for 24 hours, then asks for it again only if it changed, and keeps no failed read", async () => {
    const { clock, published, reader } = runtimes([
      converted("", 1),
      converted(appleList([{ fileSize: 8 * gibibyte, version: "18.5" }])),
      converted(appleList([{ fileSize: 9 * gibibyte, version: "18.5" }])),
    ]);
    const size = async () => (await published.installBytes("18.5", never)).bytes / gibibyte;

    expect(await size()).toBe(10);
    expect(await size()).toBe(8);
    clock.advance(DAY_MS - 1);
    expect(await size()).toBe(8);
    expect(reader.requests).toHaveLength(2);

    clock.advance(1);
    expect(await size()).toBe(8);
    expect(reader.requests[2]).toEqual({ etag: '"one"', url: IOS_RUNTIME_LIST_URL });

    clock.advance(DAY_MS);
    reader.lists.set(IOS_RUNTIME_LIST_URL, { body: "<plist/>", etag: '"two"' });
    expect(await size()).toBe(9);
  });
});
