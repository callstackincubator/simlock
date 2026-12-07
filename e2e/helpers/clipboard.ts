import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect } from "vitest";

const execFileAsync = promisify(execFile);

const PROBE_APP = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "touch-probe",
  "ios",
  "TouchProbe.app",
);
const PROBE_BUNDLE = "dev.simlock.touch-probe";

// why: DeviceHub does not forward a `simctl pbcopy` write to the Mac (#2080), only a copy an app makes
// in the simulator, so the device side is written by launching the touch probe with `--copy`.
async function copyOnDevice(udid: string, value: string): Promise<void> {
  await execFileAsync("xcrun", [
    "simctl",
    "launch",
    "--terminate-running-process",
    udid,
    PROBE_BUNDLE,
    "--copy",
    value,
  ]);
}

export async function writeClipboard(
  command: string,
  args: string[],
  value: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${String(code)}: ${stderr}`)),
    );
    child.stdin.end(value);
  });
}

export async function expectClipboardIsolated(udid: string): Promise<void> {
  const token = randomUUID();
  const host = `host-${token}`;
  const device = `device-${token}`;
  await execFileAsync("xcrun", ["simctl", "install", udid, PROBE_APP]);
  await writeClipboard("pbcopy", [], host);
  await copyOnDevice(udid, device);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect((await execFileAsync("pbpaste")).stdout, "device clipboard did not reach host").toBe(host);
  const hostAgain = `host-again-${token}`;
  await writeClipboard("pbcopy", [], hostAgain);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(
    (await execFileAsync("xcrun", ["simctl", "pbpaste", udid])).stdout,
    "host change did not reach device",
  ).toBe(device);
  const deviceAgain = `device-again-${token}`;
  await copyOnDevice(udid, deviceAgain);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect((await execFileAsync("pbpaste")).stdout, "device change did not reach host").toBe(
    hostAgain,
  );
}
