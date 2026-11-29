import { describe, expect, it } from "vitest";

import { answerDiff, isHelpCall, loadRecordings, optionDiff, recorded } from "./test-recordings.js";

const recordings = loadRecordings();
const newest = (version: string) =>
  recordings.filter((recording) => recording.tool !== "emulator" || recording.version === version);
const launch = [
  "-avd",
  "simlock",
  "-port",
  "5586",
  "-no-snapshot-save",
  "-grpc",
  "8586",
  "-grpc-use-token",
  "-crash-report-mode",
  "never",
  "-snapshot",
  "simlock_boot",
];

describe("the recording diff", () => {
  it("finds an emulator launch passing -crash-report-mode against emulator 36.1.9's recorded help (#1199, #1297), and none against 36.5.11's", () => {
    const call = { args: launch, command: "/sdk/emulator/emulator" };

    expect({
      "36.1.9.0": optionDiff(newest("36.1.9.0"), call),
      "36.5.11.0": optionDiff(newest("36.5.11.0"), call),
    }).toEqual({
      "36.1.9.0": [
        `\`emulator ${launch.join(" ")}\` passes -crash-report-mode, which the help of emulator 36.1.9.0 does not list`,
      ],
      "36.5.11.0": [],
    });
  });

  it("holds a launch to the help the same test scripted, when it scripted one", () => {
    const help = recorded("emulator", ["-help"], "36.5.11.0").stdout;

    expect(
      optionDiff(recordings, { args: [...launch, "-no-such-flag"], command: "emulator" }, help),
    ).toEqual([
      `\`emulator ${[...launch, "-no-such-flag"].join(" ")}\` passes -no-such-flag, which the help this test scripted does not list`,
    ]);
    expect(isHelpCall({ args: ["-help"], command: "/sdk/emulator/emulator" })).toBe(true);
  });

  it("finds a hand-written simctl answer naming a key simctl never prints, or giving a key another type", () => {
    const args = ["simctl", "list", "-j", "devicetypes", "runtimes"];
    const handWritten = JSON.stringify({
      devicetypes: [],
      runtimes: [
        {
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
          simlockKey: "x",
          version: 26.5,
        },
      ],
    });

    expect(
      answerDiff(
        recordings,
        { args, command: "xcrun" },
        { code: 0, stderr: "", stdout: handWritten },
      ),
    ).toEqual([
      "`xcrun simctl list -j devicetypes runtimes` $.runtimes[].simlockKey: the tool prints no such key",
      "`xcrun simctl list -j devicetypes runtimes` $.runtimes[].version: hand-written number, the tool prints string",
    ]);
  });

  it("finds nothing in the answer the tool itself printed, nor in a call no recording answers", () => {
    const args = ["simctl", "list", "-j", "devicetypes", "runtimes"];

    expect([
      ...answerDiff(recordings, { args, command: "xcrun" }, recorded("xcrun", args)),
      ...answerDiff(
        recordings,
        { args: ["simctl", "io", "booted", "screenshot"], command: "xcrun" },
        {
          code: 0,
          stderr: "",
          stdout: "{}",
        },
      ),
    ]).toEqual([]);
  });
});
