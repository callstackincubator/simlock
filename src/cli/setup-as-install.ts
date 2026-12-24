// why: what `simlock setup --install` reads from its flags and does. The wizard asks the same in
// `setup-wizard-versions.ts`, and both install through `setup-install.ts`.
import { errorMessage } from "../shared/error-message/index.js";
import { UsageError } from "./args.js";
import { gibibytes } from "./available-components.js";
import {
  installVersions,
  isBareMajor,
  isReleaseOf,
  LATEST,
  offeredAs,
  readOffers,
  untilStopped,
  useOfDisks,
  whyNot,
  type Installed,
  type Offers,
  type Version,
} from "./setup-install.js";
import type { MachineCheck, Platform } from "./setup-machine.js";
import type { StepResult } from "./setup-worker.js";
import type { CommandContext } from "./tree.js";

const INSTALL_FORM =
  "--install takes <platform>:<version>, such as ios:26.4, ios:latest or android:36";
const FLAG = /^(ios|android):(\w[\w.-]{0,63})$/;

export function parseInstalls(
  values: readonly string[],
  as: string | undefined,
): readonly Version[] {
  const versions = new Map<string, Version>();
  for (const value of values) {
    const [, platform, version] = FLAG.exec(value) ?? [];
    if (platform === undefined || version === undefined) {
      throw new UsageError(INSTALL_FORM);
    }
    if (platform === "android" && version === LATEST) {
      throw new UsageError(
        "--install android:latest is not possible: Android has no latest. Name an API level, such as android:36",
      );
    }
    versions.set(value, { platform: platform as Platform, version });
  }
  if (versions.size > 0 && as !== "worker" && as !== "gateway+worker") {
    throw new UsageError("--install needs --as worker or --as gateway+worker");
  }
  return [...versions.values()];
}

export type InstallStep = StepResult & Version & { readonly step: "install" };

export interface InstallSteps {
  readonly steps: readonly InstallStep[];
  readonly stopped: boolean;
}

function stepOf(context: CommandContext, installed: Installed): InstallStep {
  const { platform, version } = installed;
  const step = { step: "install", platform, version } as const;
  switch (installed.outcome) {
    case "installed":
      return { ...step, version: installed.exact, outcome: "done" };
    case "already-installed":
      return { ...step, version: installed.exact, outcome: "unchanged" };
    case "failed":
      return { ...step, outcome: "failed", reason: whyNot(context, installed) };
    default:
      return { ...step, outcome: "skipped", reason: whyNot(context, installed) };
  }
}

/** why: a value that is missing or looks like a flag is refused by Node in its own words, before any of Simlock's. */
export function requireInstallValues(argv: readonly string[]): void {
  const hasNone = argv.some(
    (word, index) => word === "--install" && !/^[^-]/.test(argv[index + 1] ?? ""),
  );
  if (hasNone) throw new UsageError(INSTALL_FORM);
}

/** why: a full disk, or a worker that forbids downloads, is no reason to fail for a version that is there. */
function isThere(
  offers: Offers,
  check: MachineCheck | undefined,
  { platform, version }: Version,
): string | undefined {
  const offer = offers.find((entry) => entry.platform === platform);
  const row = offeredAs(offer, version);
  if (row !== undefined) return row.installed ? row.version : undefined;
  const isListed = check?.versions?.[platform].includes(version) === true;
  return offer?.unavailable?.code === "downloads-disabled" && isListed ? version : undefined;
}

/** why: such a version needs no space, also where the list does not say that it is there. With no list the worker takes any release of a bare major that is there. */
function isKnownThere(
  offers: Offers,
  check: MachineCheck | undefined,
  { platform, version }: Version,
): boolean {
  const there = check?.versions?.[platform] ?? [];
  if (there.includes(version)) return true;
  const offer = offers.find((entry) => entry.platform === platform);
  return (
    isBareMajor(platform, version) &&
    offeredAs(offer, version) === undefined &&
    there.some((one) => isReleaseOf(one, version))
  );
}

/** why: all of them are refused at once, so no download begins for a set of versions that cannot be had. */
function tooMuch(offers: Offers, versions: readonly Version[]): string | undefined {
  const over = [...useOfDisks(offers, versions).values()].find(({ fits }) => !fits);
  if (over === undefined) return undefined;
  const { bytes, estimated, freeBytes, keepFreeBytes, total } = over;
  const about = estimated ? "about " : "";
  const both =
    bytes.ios > 0 && bytes.android > 0
      ? ` (iOS ${gibibytes(bytes.ios, Math.ceil)}, Android ${gibibytes(bytes.android, Math.ceil)})`
      : "";
  return `Nothing was downloaded, because the versions do not fit on the disk: they need ${about}${gibibytes(total, Math.ceil)}${both}, and ${gibibytes(keepFreeBytes, Math.ceil)} must stay free (diskPressure.freeBytesThreshold), but only ${gibibytes(freeBytes, Math.floor)} is free.`;
}

async function missingOnes(
  context: CommandContext,
  versions: readonly Version[],
  offers: Offers,
  check: MachineCheck | undefined,
  stopped: AbortSignal,
): Promise<readonly Installed[]> {
  const counted = versions.filter((version) => !isKnownThere(offers, check, version));
  const reason = tooMuch(offers, counted);
  if (reason !== undefined) {
    return versions.map((version) => ({ ...version, outcome: "failed", reason }));
  }
  return installVersions(context, versions, stopped, {
    onProgress: ({ platform, version }, progress) => {
      const line = JSON.stringify({ platform, version, ...progress });
      context.environment.stderr.write(`${line}\n`);
    },
  });
}

/** why: a stop is an answer here and no error, so the report still tells what the steps before it did, a new token included. */
export async function installSteps(
  context: CommandContext,
  versions: readonly Version[],
  check: MachineCheck | undefined,
): Promise<InstallSteps> {
  if (versions.length === 0) return { steps: [], stopped: false };
  return untilStopped(context, async (stopped) => {
    let installed: readonly Installed[];
    try {
      const offers = await readOffers(context, stopped);
      const there = new Map(
        versions.map((version) => [version, isThere(offers, check, version)] as const),
      );
      const missing = versions.filter((version) => there.get(version) === undefined);
      const ended =
        missing.length === 0 ? [] : await missingOnes(context, missing, offers, check, stopped);
      installed = versions.map((version) => {
        const exact = there.get(version);
        return exact === undefined
          ? (ended[missing.indexOf(version)] as Installed)
          : { ...version, outcome: "already-installed", exact };
      });
    } catch (error: unknown) {
      const reason = errorMessage(error);
      installed = versions.map((version) =>
        stopped.aborted
          ? { ...version, outcome: "not-started" }
          : { ...version, outcome: "failed", reason },
      );
    }
    return { steps: installed.map((one) => stepOf(context, one)), stopped: stopped.aborted };
  });
}
