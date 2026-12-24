import { join } from "node:path";

import type { Filesystem } from "../../../../ports/filesystem/index.js";

/** why: the paths a sandboxed worker's `xcrun` and `xcodebuild` scripts are written with (ADR 0103 §2, I17). */
export interface JailScriptPaths {
  readonly realXcrun: string;
  readonly realXcodebuild: string;
  /** why: the `libsimlock-jail.dylib` a boot inserts into the simulator's root `launchd_sim`. */
  readonly library: string;
  /** why: the folder holding every simulator's jail files, which the library finds a profile in by the simulator's UDID. */
  readonly jailRoot: string;
}

function quoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * why: every `simctl` call carries the jail's two keys, which reach only a process `simctl` starts in the simulator, and a boot is the one call that needs them: a `boot` that fails other than "already booted" ends the script with its code and its message.
 */
function prelude(paths: JailScriptPaths): string {
  return [
    "#!/bin/sh",
    `real_xcrun=${quoted(paths.realXcrun)}`,
    `export SIMCTL_CHILD_DYLD_INSERT_LIBRARIES=${quoted(paths.library)}`,
    `export SIMCTL_CHILD_SIMLOCK_JAIL_DIR=${quoted(paths.jailRoot)}`,
    "",
    "# jail_boot <device set or empty> <udid>",
    "jail_boot() {",
    '  if [ -n "$1" ]; then',
    '    err=$("$real_xcrun" simctl --set "$1" boot "$2" 2>&1 >/dev/null)',
    "  else",
    '    err=$("$real_xcrun" simctl boot "$2" 2>&1 >/dev/null)',
    "  fi",
    "  code=$?",
    '  [ "$code" -eq 0 ] && return 0',
    "  if printf '%s' \"$err\" | grep -Eiq 'current state: *Booted|already booted'; then return 0; fi",
    "  printf '%s\\n' \"$err\" >&2",
    '  return "$code"',
    "}",
    "",
  ].join("\n");
}

function xcrunScript(paths: JailScriptPaths): string {
  return `${prelude(paths)}
here=$(dirname "$0")
if [ "$1" = "simctl" ]; then
  if [ "$2" = "--set" ]; then set_path="$3"; verb="$4"; udid="$5"; else set_path=""; verb="$2"; udid="$3"; fi
  if [ "$verb" = "bootstatus" ]; then
    wait_booted=0
    for argument in "$@"; do [ "$argument" = "-b" ] && wait_booted=1; done
    if [ "$wait_booted" -eq 1 ]; then
      jail_boot "$set_path" "$udid" || exit $?
      count=$#
      while [ "$count" -gt 0 ]; do
        argument="$1"; shift; count=$((count - 1))
        [ "$argument" = "-b" ] || set -- "$@" "$argument"
      done
    fi
  fi
  exec "$real_xcrun" "$@"
fi
if [ "$1" = "xcodebuild" ]; then
  shift
  exec "$here/xcodebuild" "$@"
fi
unset SIMCTL_CHILD_DYLD_INSERT_LIBRARIES SIMCTL_CHILD_SIMLOCK_JAIL_DIR
exec "$real_xcrun" "$@"
`;
}

function xcodebuildScript(paths: JailScriptPaths): string {
  return `${prelude(paths)}
real_xcodebuild=${quoted(paths.realXcodebuild)}
set_path=""
for argument in "$@"; do
  case "$argument" in -DVTSimulatorSetLocation=*) set_path="\${argument#-DVTSimulatorSetLocation=}";; esac
done
list_devices() {
  if [ -n "$set_path" ]; then "$real_xcrun" simctl --set "$set_path" list devices; else "$real_xcrun" simctl list devices; fi
}
previous=""
for argument in "$@"; do
  if [ "$previous" = "-destination" ]; then
    case "$argument" in
      id=*|*,id=*)
        rest="\${argument#*id=}"
        udid="\${rest%%,*}"
        if list_devices | grep -F "$udid" | grep -q '(Shutdown)'; then
          jail_boot "$set_path" "$udid" || exit $?
        fi;;
    esac
  fi
  previous="$argument"
done
unset SIMCTL_CHILD_DYLD_INSERT_LIBRARIES SIMCTL_CHILD_SIMLOCK_JAIL_DIR
exec "$real_xcodebuild" "$@"
`;
}

/** why: ADR 0103 §2, I17: the two scripts agent-device's simulator daemon finds first on its `PATH`, so a simulator it boots through `xcrun` or `xcodebuild` boots with the jail's keys. */
export function jailScripts(paths: JailScriptPaths): {
  readonly xcrun: string;
  readonly xcodebuild: string;
} {
  return { xcodebuild: xcodebuildScript(paths), xcrun: xcrunScript(paths) };
}

const REAL_XCRUN = "/usr/bin/xcrun";
const REAL_XCODEBUILD = "/usr/bin/xcodebuild";

/** why: the folder of the two scripts, under the folder every simulator's jail files live in. */
export function jailBinDirectory(simlockHome: string): string {
  return join(simlockHome, "jail", "bin");
}

/** why: written at every start of a sandboxed worker, so the real paths and the build's library are always the current ones. */
export async function writeJailScripts(
  filesystem: Filesystem,
  options: { readonly simlockHome: string; readonly jailDirectory: string },
): Promise<void> {
  const bin = jailBinDirectory(options.simlockHome);
  const scripts = jailScripts({
    jailRoot: join(options.simlockHome, "jail"),
    library: join(options.jailDirectory, "libsimlock-jail.dylib"),
    realXcodebuild: REAL_XCODEBUILD,
    realXcrun: REAL_XCRUN,
  });
  await filesystem.mkdirp(bin, { mode: 0o700 });
  await filesystem.writeFileAtomic(join(bin, "xcrun"), scripts.xcrun, { mode: 0o755 });
  await filesystem.writeFileAtomic(join(bin, "xcodebuild"), scripts.xcodebuild, { mode: 0o755 });
}
