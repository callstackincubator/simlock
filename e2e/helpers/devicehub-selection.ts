import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEVICEHUB_DEFAULTS = "com.apple.dt.Devices";

/**
 * why: DeviceHub keeps the UDID it was last told to select as quoted data under
 * `lastSelectedDeviceIdentifier`; `defaults read` prints only the first and last bytes of data that
 * long, so the exported plist is the whole value.
 */
export function selectedDeviceFromPlist(plist: string): string {
  const base64 =
    /<key>lastSelectedDeviceIdentifier<\/key>\s*<data>([^<]*)<\/data>/.exec(plist)?.[1] ?? "";
  return Buffer.from(base64.replaceAll(/\s/g, ""), "base64").toString("utf8").replaceAll('"', "");
}

/**
 * why: on macOS 27 cfprefsd refuses another app's container domain to the lane's processes and
 * `defaults export` still exits 0 with an empty dict, which reads as "nothing selected" and made the
 * slow lane wait 30 s for a selection it could never see (#2086); listing the container first turns
 * that refusal into an error naming the cause. A caller that polls `selectedInDeviceHub` in `waitFor`
 * calls this once first, because `waitFor` keeps polling through a throwing predicate.
 */
export async function assertDeviceHubReadable(): Promise<void> {
  const preferences = join(
    homedir(),
    "Library/Containers/com.apple.dt.Devices/Data/Library/Preferences",
  );
  try {
    await readdir(preferences);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      throw new Error(
        `cannot read DeviceHub's preferences: ${preferences} answers ${code}; grant the app that starts the lane access to other apps' data`,
      );
    }
  }
}

export async function selectedInDeviceHub(): Promise<string> {
  await assertDeviceHubReadable();
  const { stdout } = await execFileAsync("defaults", ["export", DEVICEHUB_DEFAULTS, "-"]);
  return selectedDeviceFromPlist(stdout);
}
