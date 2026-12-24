import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import type { Filesystem } from "../filesystem/index.js";
import { DATA_DIRECTORY_MODE } from "./paths.js";

const APP = "Simlock.app";
const PROGRAM = join("Contents", "MacOS", "simlock-daemon");
const MAX_STOP_LIMIT_MS = 2 ** 32 - 1;

/** why: `CFBundleIdentifier` of the app; Login Items groups a service under the app its plist names by it (ADR 0138 §1). */
export const LAUNCHER_BUNDLE_ID = "dev.simlock.daemon";

/** why: what the launcher reads, as the top of `launcher/main.swift` states it. */
export interface ServiceFile {
  readonly node: string;
  readonly main: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly stopLimitMs: number;
}

/** why: the launcher looks for `service.json` in the folder that holds its app, so the two and its pid record share a folder of their own in the role's data directory. */
export interface LauncherPaths {
  readonly folder: string;
  readonly app: string;
  readonly program: string;
  readonly serviceFile: string;
}

export function launcherPaths(dataDirectory: string): LauncherPaths {
  const folder = join(dataDirectory, "service");
  const app = join(folder, APP);
  return { folder, app, program: join(app, PROGRAM), serviceFile: join(folder, "service.json") };
}

function packagedApp(mainPath: string): string {
  return join(dirname(mainPath), "..", "bin", APP);
}

/** why: ADR 0138 §7: a package built on a Mac without Xcode has no launcher. */
export function packageHasLauncher(filesystem: Filesystem, mainPath: string): Promise<boolean> {
  return filesystem.exists(join(packagedApp(mainPath), PROGRAM));
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/");
}

function isStopLimit(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= MAX_STOP_LIMIT_MS;
}

function isServiceFile(value: unknown): value is ServiceFile {
  if (typeof value !== "object" || value === null) return false;
  const file = value as Partial<Record<keyof ServiceFile, unknown>>;
  return (
    isAbsolutePath(file.node) &&
    isAbsolutePath(file.main) &&
    Array.isArray(file.args) &&
    file.args.every((argument) => typeof argument === "string") &&
    isStringRecord(file.environment) &&
    isStopLimit(file.stopLimitMs)
  );
}

/** why: `undefined` for every file the launcher would refuse, so the broken check and the launcher agree (ADR 0138 §2). */
export async function readServiceFile(
  filesystem: Filesystem,
  path: string,
): Promise<ServiceFile | undefined> {
  try {
    const parsed: unknown = JSON.parse(await filesystem.readFile(path));
    return isServiceFile(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** why: 0600, because the variables are the user's own. */
export async function writeServiceFile(
  filesystem: Filesystem,
  { folder, serviceFile }: LauncherPaths,
  contents: ServiceFile,
): Promise<void> {
  await filesystem.mkdirp(folder, { mode: DATA_DIRECTORY_MODE });
  await filesystem.writeFileAtomic(serviceFile, `${JSON.stringify(contents, null, 2)}\n`, {
    mode: 0o600,
  });
}

async function filesIn(filesystem: Filesystem, folder: string, inside = ""): Promise<string[]> {
  const found: string[] = [];
  for (const name of await filesystem.readdir(join(folder, inside))) {
    const path = join(inside, name);
    const { kind } = await filesystem.stat(join(folder, path));
    found.push(...(kind === "directory" ? await filesIn(filesystem, folder, path) : [path]));
  }
  return found;
}

/**
 * why: file by file, each renamed into place, so the app is never missing while a start replaces
 * it: another command would read that as a broken service and spawn a daemon beside it. A launcher
 * that runs keeps the file it was started from. The program goes last, because it is what
 * `isPackagedApp` compares, so a copy that was cut short is made again.
 */
export async function copyApp(
  filesystem: Filesystem,
  mainPath: string,
  { app, folder }: LauncherPaths,
): Promise<void> {
  const from = packagedApp(mainPath);
  const packaged = await filesIn(filesystem, from);
  await filesystem.mkdirp(app, { mode: DATA_DIRECTORY_MODE });
  for (const path of [...packaged.filter((file) => file !== PROGRAM), PROGRAM]) {
    const staged = join(folder, `.${randomUUID()}.tmp`);
    try {
      await filesystem.copyFile(join(from, path), staged);
      await filesystem.mkdirp(dirname(join(app, path)), { mode: DATA_DIRECTORY_MODE });
      await filesystem.rename(staged, join(app, path));
    } finally {
      await filesystem.rm(staged);
    }
  }
  // why: a file the signature does not name makes the app's signature invalid.
  for (const path of await filesIn(filesystem, app)) {
    if (!packaged.includes(path)) await filesystem.rm(join(app, path));
  }
}

async function digest(filesystem: Filesystem, path: string): Promise<string> {
  const hash = createHash("sha256");
  const file = await filesystem.openFile(path);
  for await (const chunk of file.read()) hash.update(chunk);
  return hash.digest("hex");
}

/** why: the program alone, because the signature inside it covers the rest of the app. */
export async function isPackagedApp(
  filesystem: Filesystem,
  mainPath: string,
  { program }: LauncherPaths,
): Promise<boolean> {
  const packaged = await digest(filesystem, join(packagedApp(mainPath), PROGRAM));
  return packaged === (await digest(filesystem, program));
}
