// why: the questions about iOS and Android versions, and their installs, which come after every
// question. What fits and what a stop leaves is in `setup-install.ts`, which the flags use too.
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { gibibytes, PLATFORM_NAMES } from "./available-components.js";
import { escapeControl as esc } from "./escape.js";
import { followUp } from "./follow-up.js";
import { InterruptedError } from "./interrupted.js";
import type { Prompts, Tally } from "./prompts.js";
import {
  installByHand,
  installVersions,
  LATEST,
  nameOf,
  readOffers,
  untilStopped,
  useOfDisks,
  whyNot,
  type DiskUse,
  type Installed,
  type InstallProgress,
  type Offer,
  type Offered,
  type Offers,
  type Version,
} from "./setup-install.js";
import {
  hasProblem,
  installCommand,
  lacksVersion,
  platformsOf,
  type MachineCheck,
  type Platform,
} from "./setup-machine.js";
import { shellWord } from "./setup-wizard-join.js";
import type { CommandContext } from "./tree.js";

/** why: what a visit of the wizard hands to these questions and gets back from them. */
interface Part {
  readonly context: CommandContext;
  readonly prompts: Prompts;
  readonly summary: (readonly [name: string, value: string])[];
  readonly flags: string[];
  failed: boolean;
  /** why: absent when the machine could not be checked. */
  readonly check: MachineCheck | undefined;
}

const NAME_WIDTH = 12;

function sizeOf(bytes: number, estimated: boolean): string {
  return `${estimated ? "about " : ""}${gibibytes(bytes, Math.ceil)}`;
}

/** why: with these a version still installs by its name, or does once the reason is dealt with. */
const BY_NAME: ReadonlySet<string> = new Set([
  "license-not-accepted",
  "list-unreadable",
  "nothing-listed",
]);

/** why: platforms with one reason share one line. */
function sayReasons({ check, prompts }: Part, offers: Offers): void {
  const names = new Map<string, Platform[]>();
  for (const { platform, unavailable } of offers) {
    if (unavailable === undefined) continue;
    // why: the check of the machine has just said what is missing and what to run for it.
    const told = check !== undefined && hasProblem(check, platform);
    const reason =
      told && unavailable.code === "tools-missing" ? "Its tools are missing" : unavailable.reason;
    names.set(reason, [...(names.get(reason) ?? []), platform]);
  }
  for (const [reason, platforms] of names) {
    const who = platforms.map((platform) => PLATFORM_NAMES[platform]).join(" and ");
    prompts.info([esc(withStop(`No ${who} version to choose now. ${reason}`))]);
  }
}

/** why: before any question, so a license to accept is known before a version is chosen. */
function sayWhatIsNotOffered(part: Part, offers: Offers): void {
  if (offers.every(({ notices, unavailable }) => unavailable === undefined && notices.length === 0))
    return;
  sayReasons(part, offers);
  const { prompts } = part;
  for (const { platform, unavailable } of offers) {
    if (unavailable !== undefined && BY_NAME.has(unavailable.code)) {
      prompts.info([`To install one later: ${installCommand(platform)}`], prompts.dim);
    }
  }
  for (const { notices } of offers) prompts.info(notices.map(esc), prompts.dim);
  prompts.gap();
}

function useOf(offers: Offers, offer: Offer, versions: readonly Version[]): DiskUse | undefined {
  return offer.disk && useOfDisks(offers, versions).get(offer.disk.id);
}

/** why: the iOS choice is made when Android is asked, so what it takes of the same disk is named. */
function besideOf({ bytes }: DiskUse, platform: Platform): string {
  const other = platform === "ios" ? "android" : "ios";
  return bytes[other] === 0
    ? ""
    : ` beside ${gibibytes(bytes[other], Math.ceil)} for ${PLATFORM_NAMES[other]}`;
}

function tallyOf(count: number, use: DiskUse | undefined, platform: Platform): Tally {
  const chosen = count === 0 ? "None chosen" : `${String(count)} chosen`;
  if (use === undefined) return { text: `${chosen}.` };
  const { bytes, estimated, fits, freeBytes, keepFreeBytes, total } = use;
  // why: 0 for versions that are being installed, whose space is set aside already.
  const size = bytes[platform] === 0 ? "" : `, ${sizeOf(bytes[platform], estimated)}`;
  const what = `${chosen}${size}${besideOf(use, platform)}`;
  const free = `${gibibytes(Math.max(0, freeBytes - total), Math.floor)} free`;
  if (count === 0) return { text: `${what}. ${free}` };
  if (fits) return { text: `${what}. Leaves ${free}` };
  return {
    text: `${what}, is too much: ${gibibytes(freeBytes, Math.floor)} is free, and ${gibibytes(keepFreeBytes, Math.ceil)} must stay free.`,
    problem: true,
  };
}

/** why: with no list from Apple there is one row, and nothing to choose between. */
async function askNewest(
  { prompts }: Part,
  { estimated, installBytes }: Offered,
  {
    fits,
    isFirst,
    isInstalling,
    platform,
  }: { fits: boolean; isFirst: boolean; isInstalling: boolean; platform: Platform },
): Promise<boolean> {
  const name = PLATFORM_NAMES[platform];
  const size = sizeOf(installBytes, estimated);
  if (!fits) {
    prompts.info([
      `The newest ${name} version needs ${size}, and the disk has no room for it. To install it later: ${installCommand(platform)}`,
    ]);
    prompts.gap();
    return false;
  }
  return prompts.confirm(
    `Install the newest ${name} version?`,
    isFirst,
    isInstalling ? "It is being installed now." : `It needs ${size}.`,
  );
}

function hintOf({ estimated, installBytes, installed }: Offered, isInstalling: boolean): string {
  if (installed) return "installed";
  return isInstalling ? "being installed now" : sizeOf(installBytes, estimated);
}

async function askPlatform(
  part: Part,
  offers: Offers,
  offer: Offer,
  before: readonly Version[],
): Promise<readonly Version[]> {
  const { check, prompts } = part;
  const { installing, platform, versions } = offer;
  const isInstalling = ({ version }: Offered): boolean => installing.includes(version);
  const [newest] = versions;
  if (newest === undefined) return [];
  const has =
    versions.some(({ installed }) => installed) || (check?.versions?.[platform].length ?? 0) > 0;
  const asVersion = ({ version }: Offered): Version => ({ platform, version });
  const use = (chosen: readonly Version[]): DiskUse | undefined =>
    useOf(offers, offer, [...before, ...chosen]);
  const fits = use([asVersion(newest)])?.fits !== false;
  if (newest.version === LATEST) {
    const yes = await askNewest(part, newest, {
      fits,
      isFirst: !has,
      isInstalling: isInstalling(newest),
      platform,
    });
    return yes ? [asVersion(newest)] : [];
  }
  if (versions.every(({ installed }) => installed)) {
    const all = versions.map(({ version }) => esc(version)).join(", ");
    prompts.info([`${PLATFORM_NAMES[platform]} ${all}: installed, with no other to choose.`]);
    prompts.gap();
    return [];
  }
  return prompts.selectMany(
    `Which ${PLATFORM_NAMES[platform]} versions should your agents get?`,
    versions.map((row) => ({
      value: asVersion(row),
      label: `${PLATFORM_NAMES[platform]} ${esc(row.version)}`,
      hint: hintOf(row, isInstalling(row)),
      fixed: row.installed,
      // why: after a stop the same visit again takes up what the worker went on with, not one more.
      ticked: isInstalling(row) || (row === newest && !has && installing.length === 0 && fits),
    })),
    (chosen) => tallyOf(chosen.length, use(chosen), platform),
  );
}

export async function askVersions(part: Part): Promise<readonly Version[]> {
  const { context, flags, prompts } = part;
  let offers: Offers;
  try {
    offers = await prompts.work(
      "Looking for the versions to install",
      (stopped) => readOffers(context, stopped),
      { stoppable: true },
    );
  } catch (error: unknown) {
    if (error instanceof InterruptedError) throw error;
    part.failed = true;
    prompts.failure("The versions were not listed", esc(withStop(errorMessage(error))));
    prompts.gap();
    return [];
  }
  sayWhatIsNotOffered(part, offers);
  const chosen: Version[] = [];
  for (const offer of offers) chosen.push(...(await askPlatform(part, offers, offer, chosen)));
  const windows = context.environment.hostPlatform === "win32";
  for (const { platform, version } of chosen) {
    flags.push(`--install ${shellWord(esc(`${platform}:${version}`), windows)}`);
  }
  return chosen;
}

function progressWords({ fraction, stage }: InstallProgress): string {
  if (stage === "waiting") return "waiting";
  return fraction === undefined ? "downloading" : `${String(Math.floor(fraction * 100))}%`;
}

function endWords({ outcome }: Installed): string {
  if (outcome === "installed" || outcome === "already-installed") return "installed";
  return outcome === "failed" ? "not installed" : "";
}

function progressRows(
  prompts: Prompts,
  versions: readonly Version[],
  words: ReadonlyMap<Version, string>,
): readonly string[] {
  // why: the label and the empty row below it.
  const room = prompts.room(2);
  const size = versions.length <= room ? versions.length : Math.max(0, room - 1);
  const more = versions.length - size;
  return [
    ...versions
      .slice(0, size)
      .map(
        (version) =>
          `${esc(nameOf(version)).padEnd(NAME_WIDTH)}  ${prompts.dim(words.get(version) ?? "waiting")}`,
      ),
    ...(more === 0 ? [] : [prompts.dim(`and ${String(more)} more`)]),
  ];
}

function sayEnd({ context, prompts }: Part, ended: readonly Installed[]): void {
  const names = (outcome: Installed["outcome"]): string =>
    ended
      .filter((one) => one.outcome === outcome)
      .map((one) => esc(nameOf(one)))
      .join(", ");
  const goingOn = names("going-on");
  if (goingOn !== "") {
    prompts.info([
      `The worker goes on with ${goingOn}. To follow it: ${followUp(context, "status")}`,
    ]);
  }
  for (const one of ended) {
    if (one.outcome === "installed" || one.outcome === "already-installed") {
      prompts.info([
        `${esc(nameOf({ ...one, version: one.exact })).padEnd(NAME_WIDTH)}  installed`,
      ]);
    } else if (one.outcome === "failed") {
      prompts.failure(`${esc(nameOf(one))} was not installed`, esc(whyNot(context, one)));
    } else if (one.outcome === "not-started") {
      prompts.info([
        `${esc(nameOf(one))} was not begun. To install it: ${esc(installByHand(context, one))}`,
      ]);
    }
  }
}

/** why: Ctrl-C ends only the wait, so what the worker goes on with is said before the visit ends. */
export async function installChosen(part: Part, versions: readonly Version[]): Promise<void> {
  const { context, prompts } = part;
  const [first] = versions;
  if (first === undefined) return;
  const words = new Map<Version, string>();
  const ended = await prompts.work(
    versions.length === 1
      ? `Installing ${esc(nameOf(first))}`
      : `Installing ${String(versions.length)} versions`,
    (asked) =>
      untilStopped(
        context,
        (stopped) =>
          installVersions(context, versions, stopped, {
            onProgress: (version, progress) => words.set(version, progressWords(progress)),
            onEnd: (installed) => {
              const version = versions.find(
                (one) => one.platform === installed.platform && one.version === installed.version,
              );
              if (version !== undefined) words.set(version, endWords(installed));
            },
          }),
        asked,
      ),
    {
      yields: true,
      picture: { during: () => progressRows(prompts, versions, words), after: () => undefined },
    },
  );
  sayEnd(part, ended);
  if (ended.some(({ outcome }) => outcome === "failed")) part.failed = true;
  if (ended.some(({ outcome }) => outcome === "going-on" || outcome === "not-started")) {
    throw new InterruptedError({ changed: true });
  }
  prompts.gap();
  sumUp(part, ended);
}

function sumUp({ context, summary }: Part, ended: readonly Installed[]): void {
  for (const platform of platformsOf(context)) {
    const here = ended.filter((one) => one.platform === platform);
    const there = here.flatMap((one) => ("exact" in one ? [esc(one.exact)] : []));
    if (there.length > 0) summary.push([PLATFORM_NAMES[platform], there.join(", ")]);
    for (const one of here) {
      if (one.outcome !== "failed") continue;
      const command = esc(installByHand(context, one));
      summary.push([PLATFORM_NAMES[platform], `${esc(one.version)} not installed: ${command}`]);
    }
  }
}

/** why: a platform that is ready and has no version cannot lease yet, and nothing was chosen that would change it. */
export function sumUpMissing(
  { check, context, summary }: Part,
  versions: readonly Version[],
): void {
  if (check === undefined) return;
  for (const platform of platformsOf(context)) {
    if (versions.some((one) => one.platform === platform)) continue;
    if (lacksVersion(check, platform)) {
      summary.push([PLATFORM_NAMES[platform], `none yet: ${installCommand(platform)}`]);
    }
  }
}
