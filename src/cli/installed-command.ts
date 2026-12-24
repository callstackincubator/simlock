// why: a shell and an agent start `simlock` by its name, which can reach another copy than the one
// that npm installed, or none.
import { posix, win32 } from "node:path";

import type { SetupReport } from "../instructions/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { CliEnvironment, CopyAccess } from "./types.js";

export interface Folders {
  /** why: where npm puts a global `simlock`, whether or not one is there. */
  readonly package: string;
  readonly bin: string;
}

type Machine = Pick<CliEnvironment, "copy" | "filesystem" | "hostPlatform">;

export function foldersOf(root: string, platform: NodeJS.Platform | undefined): Folders {
  // why: on Windows npm puts packages and commands side by side in the prefix; elsewhere in `lib/node_modules` and `bin`.
  return platform === "win32"
    ? { package: win32.join(root, "simlock"), bin: win32.dirname(root) }
    : { package: posix.join(root, "simlock"), bin: posix.join(root, "..", "..", "bin") };
}

type Command = { readonly file: string; readonly real: string } | undefined;

async function realFile(filesystem: Filesystem, path: string): Promise<string | undefined> {
  try {
    const real = await filesystem.realpath(path);
    return (await filesystem.stat(real)).kind === "file" ? real : undefined;
  } catch {
    // why: a shell too passes over what it cannot reach.
    return undefined;
  }
}

/** why: each file the name can mean, in the order the person's shell looks. */
function candidates({ path, pathExtensions }: CopyAccess, windows: boolean): readonly string[] {
  const { join } = windows ? win32 : posix;
  const endings = windows
    ? (pathExtensions ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";")
    : [""];
  return path
    .split(windows ? ";" : ":")
    .filter((folder) => folder !== "")
    .flatMap((folder) => endings.map((ending) => join(folder, `simlock${ending}`)));
}

async function firstOnPath({ copy, filesystem, hostPlatform }: Machine): Promise<Command> {
  if (copy === undefined) return undefined;
  for (const file of candidates(copy, hostPlatform === "win32")) {
    const real = await realFile(filesystem, file);
    if (real !== undefined) return { file, real };
  }
  return undefined;
}

/** why: npm links the command to a file of the package; on Windows it writes one beside the packages. */
async function isOf(
  { filesystem, hostPlatform }: Machine,
  { real }: NonNullable<Command>,
  folders: Folders,
): Promise<boolean> {
  try {
    if (hostPlatform !== "win32") {
      return real.startsWith(`${await filesystem.realpath(folders.package)}/`);
    }
    const bin = await filesystem.realpath(folders.bin);
    return win32.relative(bin, win32.dirname(real)) === "";
  } catch {
    return false;
  }
}

export type Reached =
  | { readonly by: "installed" }
  | { readonly by: "none" }
  /** why: `file` is where the shell finds it, which is what a person can look up. */
  | { readonly by: "other"; readonly file: string };

/** why: what the name `simlock` reaches in the person's shell. */
export async function reachedByName(machine: Machine, folders: Folders): Promise<Reached> {
  const command = await firstOnPath(machine);
  if (command === undefined) return { by: "none" };
  return (await isOf(machine, command, folders))
    ? { by: "installed" }
    : { by: "other", file: command.file };
}

/** why: the file npm makes for the name, which it leaves out with its setting `bin-links` off. */
export async function commandOf(machine: Machine, folders: Folders): Promise<string | undefined> {
  const windows = machine.hostPlatform === "win32";
  const file = (windows ? win32 : posix).join(folders.bin, windows ? "simlock.cmd" : "simlock");
  const real = await realFile(machine.filesystem, file);
  if (real === undefined || !(await isOf(machine, { file, real }, folders))) return undefined;
  return file;
}

interface OwnCommand {
  readonly file: string;
  readonly folders: Folders;
}

/** why: a copy with no command of npm's, such as a source checkout, has none. */
async function ownCommand(machine: Machine): Promise<OwnCommand | undefined> {
  const { copy, hostPlatform } = machine;
  if (copy === undefined) return undefined;
  const { dirname } = hostPlatform === "win32" ? win32 : posix;
  const folders = foldersOf(dirname(copy.packageRoot), hostPlatform);
  const file = await commandOf(machine, folders);
  return file === undefined ? undefined : { file, folders };
}

/** why: a person's own MCP entry must start the copy that wrote it, so it has the path where the name does not reach it. */
export async function mcpCommand(machine: Machine): Promise<string> {
  const own = await ownCommand(machine);
  if (own === undefined) return "simlock";
  return (await reachedByName(machine, own.folders)).by === "installed" ? "simlock" : own.file;
}

/** why: an entry that a team shares has the name alone, so the person is told what it starts here. */
export async function sharedMcpNotice(
  machine: Machine,
  { scope, tools }: SetupReport,
): Promise<string | undefined> {
  const isWritten = scope === "project" && tools.some(({ mcp }) => mcp?.status === "connected");
  const own = isWritten ? await ownCommand(machine) : undefined;
  if (own === undefined) return undefined;
  const reached = await reachedByName(machine, own.folders);
  if (reached.by === "installed") return undefined;
  const starts =
    reached.by === "other"
      ? `agents here start the other copy, ${reached.file},`
      : "agents here do not find it";
  const until = reached.by === "other" ? "is first on" : "is on";
  return `The MCP server in .mcp.json is simlock by its name, because a project shares that file: ${starts} until ${own.folders.bin} ${until} your PATH.`;
}
