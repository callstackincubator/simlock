import { beforeEach, describe, expect, it, vi } from "vitest";

import { runtimeRootProcesses } from "./ios-device-set.js";

interface FakeProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
}

let processes: readonly FakeProcess[] = [];

// why: `ps -axo <columns>` answered from a table, printing whichever of pid, ppid and command the call asks for.
vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: readonly string[],
    _options: unknown,
    callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
  ) => {
    const format = args[args.indexOf("-axo") + 1];
    if (file !== "ps" || format === undefined) {
      callback(new Error(`unexpected call: ${file} ${args.join(" ")}`));
      return;
    }
    const columns = format.split(",").map((column) => column.replace(/=$/, ""));
    const stdout = processes
      .map((entry) => columns.map((column) => String(entry[column as keyof FakeProcess])).join(" "))
      .join("\n");
    callback(null, { stdout: `${stdout}\n`, stderr: "" });
  },
}));

const runtime27 =
  "/Library/Developer/CoreSimulator/Volumes/iOS_24A5260a/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.0.simruntime/Contents/Resources/RuntimeRoot";
const runtime26 =
  "/Library/Developer/CoreSimulator/Volumes/iOS_23F77/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 26.5.simruntime/Contents/Resources/RuntimeRoot";

const leased = {
  deviceSet: "/var/folders/tb/x/T/simlock-e2e-lane/devices/ios",
  udid: "11111111-1111-4111-8111-111111111111",
};
const otherWorkerUdid = "22222222-2222-4222-8222-222222222222";
const otherLaneUdid = "33333333-3333-4333-8333-333333333333";

function launchdSim(pid: number, root: string, deviceDir: string): FakeProcess {
  return {
    command: `${root}/sbin/launchd_sim ${deviceDir}/data/var/run/launchd_bootstrap.plist`,
    pid,
    ppid: 1,
  };
}

function daemon(pid: number, ppid: number, root: string, binary: string): FakeProcess {
  return { command: `${root}/usr/libexec/${binary}`, pid, ppid };
}

const leasedSim = launchdSim(1100, runtime27, `${leased.deviceSet}/${leased.udid}`);
// why: a full simulator of another worker on the same Mac, on an older runtime (the MacBook Pro's iOS 26.5).
const otherWorkerSim = launchdSim(
  2100,
  runtime26,
  `/Users/someone/Library/Developer/CoreSimulator/Devices/${otherWorkerUdid}`,
);
// why: another lane's simulator on the leased device's own runtime: its daemon's command line is byte for byte the leased one's.
const otherLaneSim = launchdSim(
  3100,
  runtime27,
  `/var/folders/tb/x/T/simlock-e2e-other/devices/ios/${otherLaneUdid}`,
);

// why: the device the call names; the helper today takes only the binary, so the cast lets the reproduction call the scoped shape.
const scopedRuntimeRootProcesses = runtimeRootProcesses as (
  binary: string,
  device: { readonly deviceSet: string; readonly udid: string },
) => Promise<string[]>;

// why: an ordering the surface cannot force: which simulators the Mac has booted beside the lease is outside any e2e test's control, so the slow lane cannot pin it.
describe("runtimeRootProcesses", () => {
  beforeEach(() => {
    processes = [];
  });

  it("reports only the named simulator's daemon, not one of another simulator booted on the Mac", async () => {
    processes = [
      leasedSim,
      daemon(1101, 1100, runtime27, "logd"),
      otherWorkerSim,
      daemon(2101, 2100, runtime26, "diagnosticd"),
      otherLaneSim,
      daemon(3101, 3100, runtime27, "diagnosticd"),
    ];
    expect(
      await scopedRuntimeRootProcesses("diagnosticd", leased),
      "no diagnosticd of the leased simulator",
    ).toEqual([]);

    processes = [
      leasedSim,
      daemon(1102, 1100, runtime27, "diagnosticd"),
      otherWorkerSim,
      daemon(2101, 2100, runtime26, "diagnosticd"),
    ];
    const found = await scopedRuntimeRootProcesses("diagnosticd", leased);
    expect(
      found.map((line) => line.includes("iOS 27.0.simruntime")),
      "the leased simulator's diagnosticd, and only it",
    ).toEqual([true]);
  });
});
