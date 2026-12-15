import { iniValues } from "./avd-config.js";
import { systemImagePackage } from "./system-images.js";

/** why: a device carries no spec, so a saved source's model, API level, image tag and package come from its AVD's config: `hw.device.name` names the model and `image.sysdir.1` the image. */
export function savedKindOf(config: string):
  | {
      readonly imageTag: string;
      readonly model: string;
      readonly osVersion: string;
      readonly packageName: string;
    }
  | undefined {
  const image = /^system-images\/android-([^/]+)\/([^/]+)\/([^/\s]+)\/?$/.exec(
    iniValues(config, /^image\.sysdir\.1$/)[0] ?? "",
  );
  const [, osVersion, imageTag, abi] = image ?? [];
  if (osVersion === undefined || imageTag === undefined || abi === undefined) return undefined;
  return {
    imageTag,
    model: iniValues(config, /^hw\.device\.name$/)[0] ?? "unknown",
    osVersion,
    packageName: systemImagePackage(osVersion, imageTag, abi),
  };
}

/** why: under `Active jobs:` a running job is a `Slot #` line naming its job, and none is `N/A`; the only two forms seen (API 35, API 36.1). */
export function activeJobs(stdout: string): "none" | "work" | undefined {
  const lines = stdout.split("\n").map((line) => line.trim());
  const header = lines.indexOf("Active jobs:");
  if (header === -1) return undefined;
  const first = lines.slice(header + 1).find((line) => line !== "" && line !== "--");
  if (first === "N/A") return "none";
  if (first !== undefined && /^Slot #\d+.*ID=/.test(first)) return "work";
  return undefined;
}
