import type { ComponentAvailableOutput } from "../admin/index.js";
import { escapeControl } from "./escape.js";
import { followUp } from "./follow-up.js";
import type { CommandContext } from "./tree.js";

type OnPlatform = ComponentAvailableOutput["platforms"][number];

export const PLATFORM_NAMES = { android: "Android", ios: "iOS" } as const;

/** why: versions, notices and reasons can hold a vendor's or a tool's own words, so each line is escaped before a terminal shows it. */
export function availableComponentsText(
  context: CommandContext,
  { platforms }: ComponentAvailableOutput,
): string {
  if (platforms.length === 0)
    return "This machine can run no iOS simulators or Android emulators.\n";
  const blocks = platforms.map((entry) =>
    [PLATFORM_NAMES[entry.platform], ...platformLines(entry).map((line) => `  ${line}`)]
      .map((line) => `${escapeControl(line)}\n`)
      .join(""),
  );
  const [example] = platforms.flatMap(({ platform, versions }) =>
    versions
      .filter(({ fits, installed }) => fits && !installed)
      .map(({ version }) => followUp(context, `component install ${platform} ${version}`)),
  );
  return [
    ...blocks,
    ...(example === undefined
      ? []
      : [`${escapeControl(`Install one by its version: ${example}`)}\n`]),
  ].join("\n");
}

/** why: only an emulator image needs the Android SDK, its licence and Google's list, so these codes do not say that nothing installs on Android; downloads that are off do. A list that says nothing does not stop an install by name. */
function nothingWord(
  platform: OnPlatform["platform"],
  code: NonNullable<OnPlatform["unavailable"]>["code"],
): string {
  if (platform === "ios" || code === "downloads-disabled") return "Nothing to install";
  return code === "tools-missing" || code === "license-not-accepted"
    ? "No emulator image can be installed"
    : "No emulator image is listed";
}

function platformLines({ disk, notices, platform, unavailable, versions }: OnPlatform): string[] {
  const rows = versions.map((row) => ({
    size: `${row.estimated ? "about " : ""}${gibibytes(row.installBytes, Math.ceil)}`,
    state: row.installed ? "installed" : row.fits ? "" : "does not fit",
    version: row.version,
  }));
  const versionWidth = Math.max(0, ...rows.map(({ version }) => version.length));
  const sizeWidth = Math.max(0, ...rows.map(({ size }) => size.length));
  return [
    ...(unavailable === undefined
      ? []
      : [`${nothingWord(platform, unavailable.code)}: ${unavailable.reason}`]),
    ...(unavailable?.installBytes === undefined
      ? []
      : [
          `An install by name is counted as about ${gibibytes(unavailable.installBytes, Math.ceil)}.`,
        ]),
    ...rows.map(({ size, state, version }) =>
      `${version.padEnd(versionWidth)}  ${size.padStart(sizeWidth)}  ${state}`.trimEnd(),
    ),
    ...(disk === undefined
      ? []
      : [
          `Free disk space: ${gibibytes(disk.freeBytes, Math.floor)}. An install must leave ${gibibytes(disk.keepFreeBytes, Math.ceil)} free.`,
        ]),
    ...notices,
  ];
}

/** why: a need is rounded up and the room down, so the printed numbers never promise a fit the worker refuses. */
export function gibibytes(bytes: number, round: (value: number) => number): string {
  return `${(round((bytes / 1024 ** 3) * 10) / 10).toFixed(1)} GiB`;
}
