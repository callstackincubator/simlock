import type { DriverToolVersion } from "../../driver-api/index.js";
import type { ProcessRunner } from "../../ports/process/index.js";

// why: `xcodebuild -version` answers in about a second; a first run after an Xcode update can take
// longer while it checks its components, and a hang must not hold host facts forever.
const XCODE_VERSION_TIMEOUT_MS = 15_000;

/** why: what `simlock doctor` shows of the Xcode every iOS backend runs on; the command line tools alone have none. */
export async function iosToolVersions(
  processRunner: ProcessRunner,
): Promise<readonly DriverToolVersion[]> {
  const result = await processRunner.run("xcodebuild", ["-version"], {
    timeoutMs: XCODE_VERSION_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    if (/requires Xcode/.test(result.stderr)) return [];
    throw new Error(`xcodebuild -version exited with ${String(result.code)}`);
  }
  const version = /^Xcode (\S+)$/m.exec(result.stdout)?.[1];
  const build = /^Build version (\S+)$/m.exec(result.stdout)?.[1];
  if (version === undefined) throw new Error("xcodebuild -version printed no Xcode version");
  return [{ name: "xcode", version, ...(build === undefined ? {} : { build }) }];
}
