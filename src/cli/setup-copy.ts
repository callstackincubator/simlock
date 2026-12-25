// why: what setup leaves behind names the copy of Simlock that wrote it, so setup from another copy
// first sees to the one npm installs globally, and then goes on in it.
import { dirname, join, win32 } from "node:path";

import { isNewerVersion } from "../contract/grammar/index.js";
import type { NpmOutcome } from "../ports/service/index.js";
import type { Terminal } from "../ports/host/index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";
import { checkInstall } from "../updater/index.js";
import { HELD_SIGNALS, holdingSignals, noticeTo } from "./daemon-service.js";
import { escapeControl as esc, escapeControlLines } from "./escape.js";
import { commandOf, foldersOf, reachedByName, type Folders } from "./installed-command.js";
import { INTERRUPTED_EXIT_CODE, InterruptedError } from "./interrupted.js";
import { Prompts } from "./prompts.js";
import { SetupInstallError } from "./setup-copy-error.js";
import type { CommandContext } from "./tree.js";
import type { CopyAccess } from "./types.js";
import { UsageError } from "./usage-error.js";

const BY_HAND = "npm i -g simlock";
const WITH_COMMAND = "To make it, run npm i -g simlock --bin-links";
const GO_ON = "To go on: simlock setup";

type Found =
  /** why: the copy that runs is the global one, so setup goes on where it is. */
  | { readonly state: "this"; readonly folders: Folders }
  | {
      readonly state: "blocked";
      readonly reason: string;
      /** why: an older copy is there, so there is nothing to install. */
      readonly isUpdate: boolean;
    }
  | {
      readonly state: "present" | "older" | "none";
      readonly folders: Folders;
      /** why: the version there; empty when there is none. */
      readonly there: string;
      /** why: the version of the copy that runs. */
      readonly here: string;
    };
type Copy = Exclude<Found, { readonly state: "blocked" | "this" }>;

interface Setup {
  readonly context: CommandContext;
  readonly copy: CopyAccess;
}

function copyOf(context: CommandContext): CopyAccess {
  const { copy } = context.environment;
  if (copy === undefined) throw new Error("No copy of Simlock can be installed from here");
  return copy;
}

async function globalRoot({ copy }: Setup): Promise<NpmOutcome> {
  try {
    return await (await copy.npm()).globalRoot();
  } catch (error: unknown) {
    return { ok: false, message: errorMessage(error) };
  }
}

async function versionAt({ context }: Setup, folder: string): Promise<string | undefined> {
  const { filesystem } = context.environment;
  if (!(await filesystem.exists(folder))) return "";
  try {
    const { name, version } = JSON.parse(
      await filesystem.readFile(join(folder, "package.json")),
    ) as { readonly name?: unknown; readonly version?: unknown };
    return name === "simlock" && typeof version === "string" && version !== ""
      ? version
      : undefined;
  } catch {
    return undefined;
  }
}

/** why: only a shell of a Unix knows `~`, and on Windows npm puts the commands in the prefix itself. */
export function ownFolder({
  homeDirectory,
  hostPlatform,
}: Pick<CommandContext["environment"], "homeDirectory" | "hostPlatform">): string {
  if (hostPlatform !== "win32") {
    return "run npm config set prefix ~/.npm-global, and add ~/.npm-global/bin to your PATH.";
  }
  const prefix = win32.join(homeDirectory, ".npm-global");
  return `run npm config set prefix "${prefix}", and add ${prefix} to your PATH.`;
}

function notWritable(folder: string, environment: CommandContext["environment"]): string {
  return [
    `You cannot write to npm's global folder ${folder}. Setup never runs npm with sudo, because simlock update could not update that copy. There are two ways out, and then run npx simlock again:`,
    "Use a Node of your own, for example from nvm or fnm.",
    `Or give npm a folder of your own: ${ownFolder(environment)}`,
  ].join("\n");
}

async function lookAt(setup: Setup): Promise<Found> {
  const { context, copy } = setup;
  const { filesystem, hostPlatform } = context.environment;
  const root = await globalRoot(setup);
  if (!root.ok) {
    return {
      state: "blocked",
      reason: `npm did not name its global folder: ${root.message}`,
      isUpdate: false,
    };
  }
  const npm = { globalRoot: async () => root };
  const folders = foldersOf(root.output.trim(), hostPlatform);
  if ((await checkInstall({ npm, filesystem, packageRoot: copy.packageRoot })).ok) {
    return { state: "this", folders };
  }
  const here = await copy.version();
  const there = await versionAt(setup, folders.package);
  if (there === undefined) {
    return {
      state: "blocked",
      isUpdate: false,
      reason: `${folders.package} is there and is not a Simlock that setup can read. Take it away, or install Simlock over it with ${BY_HAND}, then run npx simlock again`,
    };
  }
  if (there !== "" && !isNewerVersion(here, there)) {
    return { state: "present", folders, there, here };
  }
  const isUpdate = there !== "";
  for (const folder of [dirname(folders.package), folders.bin]) {
    if (!(await filesystem.isFolderWritable(folder))) {
      return { state: "blocked", reason: notWritable(folder, context.environment), isUpdate };
    }
  }
  return { state: isUpdate ? "older" : "none", folders, there, here };
}

/** why: `simlock update` is the installed copy's own, because it asks the daemon that runs from it. */
function updateArgs({ daemonFlag, environment }: CommandContext, version: string): string[] {
  const isAbsent = daemonFlag === "gateway" && !environment.daemonHome.gatewayPresent;
  const flag = daemonFlag === undefined || isAbsent ? [] : [`--${daemonFlag}`];
  return [...flag, "update", "--version", version];
}

/** why: npm and `simlock update` can both end well and leave another version, such as after a Ctrl-C while the update waits for a lease. */
async function makeSure(setup: Setup, { folders, here }: Copy): Promise<void> {
  const now = await versionAt(setup, folders.package);
  if (now !== undefined && now !== "" && !isNewerVersion(here, now)) return;
  throw new SetupInstallError(
    now === undefined || now === ""
      ? `The install ended without an error, and ${folders.package} holds no Simlock`
      : `Simlock ${now} is still installed. Run simlock update, then simlock setup`,
  );
}

/** why: npm also ends well when it makes no command, and then neither a shell nor an agent finds Simlock. */
async function makeSureOfCommand({ context }: Setup, { folders, here }: Copy): Promise<void> {
  if ((await commandOf(context.environment, folders)) !== undefined) return;
  throw new SetupInstallError(
    `Simlock ${here} is installed in ${folders.package}, but npm made no simlock command in ${folders.bin}, as when its setting bin-links is off. ${WITH_COMMAND}, then simlock setup`,
    true,
  );
}

/** why: npm runs in a process group of its own, so it is ended here, and what it left is known only after its end. */
async function untilStopped<T>(
  environment: CommandContext["environment"],
  work: (stop: AbortSignal) => Promise<T>,
  asked?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  asked?.addEventListener("abort", stop, { once: true });
  for (const signal of HELD_SIGNALS) environment.signals.on(signal, stop);
  try {
    return await holdingSignals(environment, () => work(controller.signal));
  } finally {
    for (const signal of HELD_SIGNALS) environment.signals.off(signal, stop);
  }
}

function stoppedWith(words: string): InterruptedError {
  return new InterruptedError({ cause: new Error(words) });
}

async function afterStop(setup: Setup, copy: Copy, isDone: boolean): Promise<string> {
  const { package: folder } = copy.folders;
  if (isDone) return `Simlock is installed, and nothing was set up. ${GO_ON}`;
  return (await isLeft(setup, copy))
    ? `npm left a part of Simlock in ${folder}, and nothing was set up. To repair it: ${BY_HAND}`
    : "Simlock was not installed, and nothing was set up.";
}

function isLeft({ context }: Setup, { folders }: Copy): Promise<boolean> {
  return context.environment.filesystem.exists(folders.package);
}

/** why: an npm that has to be killed, such as at its time limit, takes nothing back. */
async function afterFailure(setup: Setup, copy: Copy, message: string): Promise<string> {
  const failed = `npm i -g simlock@${copy.here} failed: ${message}`;
  return (await isLeft(setup, copy))
    ? `${withStop(failed)} npm left a part of Simlock in ${copy.folders.package}. To repair it: ${BY_HAND}`
    : failed;
}

/** why: `asked` is a Ctrl-C the wizard read as a key; a signal is seen here. */
function install(
  setup: Setup,
  copy: Copy,
  environment = setup.context.environment,
  asked?: AbortSignal,
): Promise<void> {
  const spec = `simlock@${copy.here}`;
  return untilStopped(
    environment,
    async (stop) => {
      const answer = await (
        await setup.copy.npm()
      )
        .install(spec, { stop })
        .catch((error: unknown): NpmOutcome => ({ ok: false, message: errorMessage(error) }));
      if (stop.aborted) throw stoppedWith(await afterStop(setup, copy, answer.ok));
      if (!answer.ok) throw new SetupInstallError(await afterFailure(setup, copy, answer.message));
      await makeSure(setup, copy);
      await makeSureOfCommand(setup, copy);
    },
    asked,
  );
}

async function update(setup: Setup, copy: Copy, stdout?: "stderr"): Promise<void> {
  const { signals } = setup.context.environment;
  const args = updateArgs(setup.context, copy.here);
  let isStopped = false;
  const stop = (): void => void (isStopped = true);
  for (const signal of HELD_SIGNALS) signals.on(signal, stop);
  let code: number;
  try {
    code = await setup.copy.run(copy.folders.package, args, stdout && { stdout });
  } finally {
    for (const signal of HELD_SIGNALS) signals.off(signal, stop);
  }
  if (isStopped) {
    // why: Ctrl-C ends only the following of an update, which the daemon carries on.
    throw stoppedWith(
      `Nothing was set up. An update that has begun goes on: simlock status shows it. When it has ended: simlock setup`,
    );
  }
  if (code !== 0) {
    throw new SetupInstallError(
      `simlock update exited with ${String(code)}, and Simlock ${copy.there} was not updated`,
    );
  }
  await makeSure(setup, copy);
}

/** why: the person's shell, and agents that run `simlock`, may reach another copy or none, which is told before setup goes on. */
async function pathNotice(
  { context: { environment } }: Setup,
  folders: Folders,
): Promise<string | undefined> {
  const reached = await reachedByName(environment, folders);
  const { bin } = folders;
  if (reached.by === "installed") return undefined;
  if ((await commandOf(environment, folders)) === undefined) {
    const finds =
      reached.by === "other" ? `find the other copy, ${reached.file}` : "do not find it";
    return `The Simlock in ${folders.package} has no simlock command in ${bin}, so your shell and your agents ${finds}. ${WITH_COMMAND}.`;
  }
  if (reached.by === "none") {
    return `${bin} is not on your PATH, so your shell and your agents do not find simlock. Add it.`;
  }
  return `The simlock on your PATH is another copy, ${reached.file}, and not the one in ${bin} that setup uses. Put ${bin} first on your PATH, and take the other copy away with the tool that installed it.`;
}

function newerNotice({ here, state, there }: Copy): string | undefined {
  return state === "present" && isNewerVersion(there, here)
    ? `Simlock ${there} is installed, which is newer than ${here}. Setup goes on with it.`
    : undefined;
}

/** why: the same command line, so no secret is where the person did not put it, and what stdin holds is still unread. */
function goOn(
  { context, copy }: Setup,
  { folders }: Copy,
  continued?: CopyAccess["continued"],
): Promise<number> {
  const args = context.argv.filter((word) => word !== "--install-cli");
  return copy.run(folders.package, args, { continued });
}

/** why: npx prefers the copy of the project it runs in, and else the global one, which stays. */
async function isOfProject(context: CommandContext): Promise<boolean> {
  const { copy } = context.environment;
  if (copy?.viaNpx !== true) return false;
  const { filesystem } = context.environment;
  const root = await globalRoot({ context, copy });
  if (!root.ok) return false;
  const npm = { globalRoot: async () => root };
  return !(await checkInstall({ npm, filesystem, packageRoot: copy.packageRoot })).ok;
}

const HOW = { none: "installed", older: "updated", present: "present" } as const;

/** why: `undefined` lets this copy go on; a number is how the setup in the installed copy ended. */
export async function setUpFromFlags(
  context: CommandContext,
  installs: boolean,
): Promise<number | undefined> {
  const { environment } = context;
  if (!installs) {
    // why: a service records the path of the copy that wrote it; npm empties the cache an npx copy runs from, and a project's copy goes with the project.
    const inCache = environment.service?.fromNpx === true;
    if (!inCache && !(await isOfProject(context))) return undefined;
    const place = inCache ? "is in npm's npx cache" : "belongs to a project";
    throw new UsageError(
      `This copy of Simlock ${place}, and what setup installs needs a copy that stays. Add --install-cli, or run ${BY_HAND}, then simlock setup`,
    );
  }
  const setup = { context, copy: copyOf(context) };
  const found = await lookAt(setup);
  const notice = noticeTo(environment);
  if (found.state === "this") {
    const other = await pathNotice(setup, found.folders);
    if (other !== undefined) notice(other);
    return undefined;
  }
  if (found.state === "blocked") throw new SetupInstallError(found.reason);
  if (found.state === "none") {
    notice(`Installing simlock ${found.here} with npm i -g in ${found.folders.package}`);
    await install(setup, found);
  } else if (found.state === "older") {
    notice(`Updating simlock ${found.there} to ${found.here}`);
    await update(setup, found, "stderr");
  }
  for (const line of [newerNotice(found), await pathNotice(setup, found.folders)]) {
    if (line !== undefined) notice(line);
  }
  return goOn(setup, found, HOW[found.state]);
}

function byHand(isUpdate: boolean): string {
  return isUpdate
    ? "To update Simlock yourself: simlock update"
    : `To install Simlock yourself: ${BY_HAND}`;
}

function failure(prompts: Prompts, reason: string, isUpdate: boolean, isInstalled = false): number {
  const [first = "", ...rest] = escapeControlLines(reason).split("\n");
  prompts.failure(
    isInstalled
      ? "Simlock has no command"
      : `Simlock was not ${isUpdate ? "updated" : "installed"}`,
    first,
  );
  prompts.info(rest.filter((line) => line !== ""));
  prompts.say("", `Nothing was set up.${isInstalled ? "" : ` ${byHand(isUpdate)}`}`, "");
  return 1;
}

async function askAndPut(setup: Setup, found: Copy, prompts: Prompts): Promise<boolean> {
  const { folders, here, there } = found;
  const isOlder = found.state === "older";
  const reached = await reachedByName(setup.context.environment, folders);
  const [present, where] =
    reached.by === "other"
      ? ["Another copy of Simlock is on your PATH.", `That copy is ${esc(reached.file)}. `]
      : ["Simlock is not installed on this machine.", ""];
  const wanted = await prompts.confirm(
    isOlder
      ? `Simlock ${esc(there)} is installed on this machine. Update it to ${here} with simlock update?`
      : `${present} Install simlock ${here} with npm i -g?`,
    true,
    `${isOlder ? "" : where}Setup goes on in the copy in ${esc(folders.package)}.`,
  );
  if (!wanted) {
    prompts.say(`Nothing was changed. ${byHand(isOlder)}`, "");
    return false;
  }
  if (isOlder) await prompts.release(() => update(setup, found));
  else {
    // why: a line of a held signal would go into the drawing.
    const quiet = { ...setup.context.environment, stderr: { write: () => undefined } };
    await prompts.work(
      `Installing simlock ${here}`,
      (stopped) => install(setup, found, quiet, stopped),
      { yields: true },
    );
  }
  const notice = await pathNotice(setup, folders);
  if (notice !== undefined) prompts.info([esc(notice)]);
  prompts.stopIfInterrupted();
  prompts.gap();
  return true;
}

/** why: work that was stopped says itself what it left; a question that was not answered changed nothing. */
async function wordsFor(
  { cause }: InterruptedError,
  setup: Setup,
  found: Exclude<Found, { readonly state: "this" }>,
): Promise<string> {
  if (cause !== undefined) return errorMessage(cause);
  return found.state !== "blocked" && (await isPut(setup, found))
    ? `Simlock is installed, and nothing was set up. ${GO_ON}`
    : "Nothing was changed.";
}

/** why: the first question of the wizard. `undefined` is a yes that was carried out; a number ends the command. */
async function visit(
  setup: Setup,
  found: Exclude<Found, { readonly state: "this" }>,
  terminal: Terminal,
): Promise<number | undefined> {
  const prompts = new Prompts(terminal, setup.context.environment.clock);
  const isUpdate = found.state === "blocked" ? found.isUpdate : found.state === "older";
  try {
    if (found.state === "blocked") {
      prompts.say("", `${prompts.accent("simlock")} ${prompts.bold("setup")}`, "");
      return failure(prompts, withStop(found.reason), isUpdate);
    }
    // why: loaded for a terminal alone, as the wizard is.
    const { openSetup } = await import("./setup-animation.js");
    await openSetup(prompts, terminal, { opening: true });
    return (await askAndPut(setup, found, prompts)) ? undefined : 1;
  } catch (error: unknown) {
    if (error instanceof SetupInstallError) {
      return failure(prompts, withStop(error.message), isUpdate, error.isInstalled);
    }
    if (!(error instanceof InterruptedError)) throw error;
    prompts.say("", `Stopped. ${esc(await wordsFor(error, setup, found))}`, "");
    return INTERRUPTED_EXIT_CODE;
  } finally {
    prompts.close();
  }
}

async function isPut(setup: Setup, found: Copy): Promise<boolean> {
  return makeSure(setup, found).then(
    () => true,
    () => false,
  );
}

/** why: `undefined` lets the wizard open in this copy, which is then one that stays. */
export async function setUpFromNpx(
  context: CommandContext,
  terminal: Terminal,
): Promise<number | undefined> {
  const { copy, service, stdout } = context.environment;
  if (service?.fromNpx !== true && copy?.viaNpx !== true) return undefined;
  const setup = { context, copy: copyOf(context) };
  const found = await lookAt(setup);
  if (found.state === "this") {
    const notice = await pathNotice(setup, found.folders);
    if (notice !== undefined) stdout.write(`${esc(notice)}\n`);
    return undefined;
  }
  if (found.state !== "present") {
    const code = await visit(setup, found, terminal);
    if (code !== undefined || found.state === "blocked") return code;
    return goOn(setup, found, HOW[found.state]);
  }
  // why: with nothing to ask, setup opens in the installed copy, and its first lines are the only ones.
  for (const line of [newerNotice(found), await pathNotice(setup, found.folders)]) {
    if (line !== undefined) stdout.write(`${esc(line)}\n`);
  }
  return goOn(setup, found);
}
