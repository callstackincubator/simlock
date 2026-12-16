import type { VirtualDriverDevice } from "../../driver-api/index.js";
import { ScreenUnavailableError } from "../../driver-api/io/screen/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";
import type { TcpStreamConnector } from "../../ports/tcp/index.js";
import type { ScreenTarget } from "./screen/index.js";

// why: an emulator's capture target -- the same `adb -s <serial> …` with this driver's scoped env
// that every other emulator call carries, and raw connections to Simlock's own adb server. A phone
// gets its target from the physical handler, behind that server's version check; the capture itself
// names neither a port nor a check.
export function emulatorScreenTarget(
  processRunner: ProcessRunner,
  adb: string,
  tcp: TcpStreamConnector,
  serverPort: number,
  env: () => NodeJS.ProcessEnv,
  serial: string,
  device: VirtualDriverDevice,
): ScreenTarget {
  if (serial === "") {
    throw new ScreenUnavailableError(
      `${device.deviceId} is not running, so it has no screen to stream`,
    );
  }
  return {
    connect: async (timeoutMs) => await tcp.connect(serverPort, timeoutMs),
    serial,
    spawn: async (args) => processRunner.spawn(adb, ["-s", serial, ...args], { env: env() }),
    run: async (args, timeoutMs) =>
      await processRunner.run(adb, ["-s", serial, ...args], { env: env(), timeoutMs }),
  };
}
