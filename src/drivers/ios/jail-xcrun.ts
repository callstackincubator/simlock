/** why: the paths a sandboxed worker's `xcrun` and `xcodebuild` scripts are written with (ADR 0103 §2, I17). */
export interface JailScriptPaths {
  readonly realXcrun: string;
  readonly realXcodebuild: string;
  /** why: the `libsimlock-jail.dylib` a boot inserts into the simulator's root `launchd_sim`. */
  readonly library: string;
  /** why: the folder holding every simulator's jail files, which the library finds a profile in by the simulator's UDID. */
  readonly jailRoot: string;
}

export function jailScripts(_paths: JailScriptPaths): {
  readonly xcrun: string;
  readonly xcodebuild: string;
} {
  return { xcodebuild: "", xcrun: "" };
}
