import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { expectClipboardIsolated } from "./clipboard.js";

type Sync = "off" | "before device write" | "after device write";
// why: on Xcode 27.2 DeviceHub did not forward a `simctl pbcopy` write to the Mac (#2080), so
// "app copies only" forwards just a copy an app makes in the simulator, here `simctl launch … --copy <text>`;
// "second app copy only" forwards that only from the second device write on, which reaches the last check.
type DeviceSync = "off" | "app copies only" | "every device write" | "second app copy only";

const clipboards = { device: "", host: "" };
let hostToDevice: Sync = "off";
let deviceToHost: DeviceSync = "off";

let hostWrites = 0;
let deviceWrites = 0;

const forwardsDeviceWrite: Record<DeviceSync, (byApp: boolean) => boolean> = {
  off: () => false,
  "app copies only": (byApp) => byApp,
  "every device write": () => true,
  "second app copy only": (byApp) => byApp && deviceWrites === 2,
};

// why: the first host write of "before device write" syncs at once, so the device write that follows
// overwrites it; its later host writes sync after 1 s, a latency the host-again wait must outlast.
function hostWriteSyncs(value: string): void {
  hostWrites += 1;
  if (hostToDevice === "before device write" && hostWrites === 1) {
    clipboards.device = value;
    return;
  }
  const delay = hostToDevice === "before device write" ? 1_000 : 500;
  setTimeout(() => {
    clipboards.device = value;
  }, delay);
}

function write(target: "device" | "host", value: string, byApp = false): void {
  clipboards[target] = value;
  if (target === "host") {
    if (hostToDevice !== "off") hostWriteSyncs(value);
    return;
  }
  deviceWrites += 1;
  if (!forwardsDeviceWrite[deviceToHost](byApp)) return;
  setTimeout(() => {
    clipboards.host = value;
  }, 500);
}

vi.mock("node:child_process", () => ({
  execFile: (command: string, args: unknown, callback?: unknown) => {
    const done = (typeof args === "function" ? args : callback) as (
      error: null,
      result: { stderr: string; stdout: string },
    ) => void;
    const argv = Array.isArray(args) ? (args as string[]) : [];
    const copy = argv.indexOf("--copy");
    if (argv[1] === "launch" && copy !== -1) write("device", argv[copy + 1] ?? "", true);
    if (argv[1] === "launch" || argv[1] === "install") {
      done(null, { stderr: "", stdout: "" });
      return;
    }
    const target = command === "pbpaste" ? "host" : "device";
    done(null, { stderr: "", stdout: clipboards[target] });
  },
  spawn: (command: string) => {
    const child = Object.assign(new EventEmitter(), {
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => undefined }),
      stdin: {
        end: (value: string) => {
          write(command === "pbcopy" ? "host" : "device", value);
          queueMicrotask(() => child.emit("close", 0));
        },
      },
    });
    return child;
  },
}));

async function outcome(sync: Sync, deviceSync: DeviceSync = "off"): Promise<string> {
  clipboards.device = "";
  clipboards.host = "";
  hostToDevice = sync;
  deviceToHost = deviceSync;
  hostWrites = 0;
  deviceWrites = 0;
  const result = expectClipboardIsolated("UDID").then(
    () => "passed",
    (error: Error) => error.message.split(":")[0] ?? "",
  );
  await vi.advanceTimersByTimeAsync(20_000);
  return result;
}

// why: an ordering the surface cannot force: the slow lane's real clipboards decide when a sync
// lands, so only this fake pair can land it before or after the device write.
describe("expectClipboardIsolated", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes when neither clipboard syncs", async () => {
    expect(await outcome("off")).toBe("passed");
  });

  it("reports host-to-device sync at the same check whether it lands before or after the device write", async () => {
    expect([await outcome("before device write"), await outcome("after device write")]).toEqual([
      "host change did not reach device",
      "host change did not reach device",
    ]);
  });

  it("reports device-to-host sync at the first device check whether it forwards every device write or only an app's copy", async () => {
    expect([
      await outcome("off", "every device write"),
      await outcome("off", "app copies only"),
    ]).toEqual(["device clipboard did not reach host", "device clipboard did not reach host"]);
  });

  it("reports a second app copy that reaches the host at the last check", async () => {
    expect(await outcome("off", "second app copy only")).toBe("device change did not reach host");
  });
});
