// why: npm starts a command with variables and `PATH` entries of its own. They tell an `npx simlock`
// from every other start, and none of them may reach what setup leaves behind.
import { posix, win32 } from "node:path";

import type { CopyAccess } from "./types.js";

const CONTINUED = "SIMLOCK_SETUP_CONTINUED";
const CONTINUED_AFTER = ["installed", "updated", "present"] as const;
/** why: npm 11 and later quote the command's name. */
const RUNS_SIMLOCK = /^(["']?)simlock\1(?:\s|$)/;
const NPM_BIN = /[\\/]node_modules[\\/]\.bin[\\/]?$/;
const NODE_GYP_BIN = /[\\/]run-script[\\/]lib[\\/]node-gyp-bin[\\/]?$/;
/** why: what npm says of the run under way, name by name: `NPM_TOKEN` and its like are the person's. */
const OF_THIS_RUN =
  /^(?:npm_(?:command|execpath|node_execpath|lifecycle_(?:event|script)|(?:old|new)_version|package_(?:json|name|version|resolved|integrity|dev|optional|peer|dev_optional|(?:bin|config|engines)(?:_.*)?))|npm_config_(?:call|global_prefix|include_workspace_root|init_module|local_prefix|node_gyp|npm_version|package|user_agent|workspaces?|yes)|INIT_CWD|COLOR)$/;
const OF_THIS_RUN_ON_WINDOWS = new RegExp(OF_THIS_RUN.source, "i");

export function isInNpxCache(path: string): boolean {
  return path.split(/[\\/]/).includes("_npx");
}

/**
 * why: every program below an `npx` run inherits `npm_command=exec`, an agent started with
 * `npx claude` too, so the command that npm was asked to run must be `simlock` itself.
 */
export function startedByNpx(env: NodeJS.ProcessEnv, path: string): boolean {
  if (env.npm_command !== "exec") return false;
  const script = env.npm_lifecycle_script;
  return script === undefined ? isInNpxCache(path) : RUNS_SIMLOCK.test(script);
}

/** why: npm puts its folders in front, the last of them for `node-gyp`, and its global one first when it runs a global copy. A script may have put one of its own between them, which stays. */
function withoutNpmFolders(
  path: string,
  { npm_config_global_prefix: prefix = "" }: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const windows = platform === "win32";
  const separator = windows ? ";" : ":";
  const globalBin = windows ? prefix : posix.join(prefix, "bin");
  const folders = path.split(separator);
  const last = folders.findLastIndex((folder) => NODE_GYP_BIN.test(folder));
  const isNpms = (folder: string): boolean =>
    folder === globalBin || NPM_BIN.test(folder) || NODE_GYP_BIN.test(folder);
  return folders.filter((folder, at) => at > last || !isNpms(folder)).join(separator);
}

/**
 * why: npm also hands down the folders and files it worked out for itself, as if they were settings.
 * They belong to the Node that ran it, which is not always the one that runs setup. A person's own
 * value differs from them, and stays: an install must follow it.
 */
function workedOut(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Readonly<Record<string, (value: string) => boolean>> {
  const { DESTDIR = "", npm_config_global_prefix: prefix, npm_node_execpath: node = "" } = env;
  const windows = platform === "win32";
  const { dirname, join } = windows ? win32 : posix;
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const beside = windows ? dirname(node) : join(DESTDIR, dirname(dirname(node)));
  const isDefault = (name: string) => (value: string) =>
    prefix !== undefined && value === join(prefix, "etc", name);
  return {
    npm_config_prefix: (value) => value === beside,
    npm_config_globalconfig: isDefault("npmrc"),
    npm_config_global_ignore_file: isDefault("npmignore"),
    npm_config_userconfig: (value) => value === join(home, ".npmrc"),
    npm_config_cache: (value) =>
      value === (windows ? join(env.LOCALAPPDATA ?? "", "npm-cache") : join(home, ".npm")),
    // why: npm names the editor it would open when the person names none.
    [windows ? "editor" : "EDITOR"]: (value) => value === "vi" || /\\notepad\.exe$/i.test(value),
    npm_config_noproxy: (value) => ["", env.NO_PROXY, env.no_proxy].includes(value),
  };
}

/** why: the environment the person has without npm's run around it. Outside of npm nothing changes. */
export function withoutNpm(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const { npm_node_execpath: node } = env;
  if (node === undefined) return { ...env };
  const own = workedOut(env, platform);
  // why: only Windows takes two spellings for one name; elsewhere a name in capitals is the person's.
  const windows = platform === "win32";
  const ofThisRun = windows ? OF_THIS_RUN_ON_WINDOWS : OF_THIS_RUN;
  return Object.fromEntries(
    Object.entries(env)
      .filter(
        ([name, value = ""]) =>
          !ofThisRun.test(name) &&
          own[windows ? name.toLowerCase() : name]?.(value) !== true &&
          !(name === "NODE" && value === node),
      )
      .map(([name, value]) => [
        name,
        /^path$/i.test(name) && value !== undefined
          ? withoutNpmFolders(value, env, platform)
          : value,
      ]),
  );
}

/** why: a setup that went on from another copy is told so once: what it starts itself must not inherit it. */
export function takeContinued(env: NodeJS.ProcessEnv): CopyAccess["continued"] {
  const value = env[CONTINUED];
  delete env[CONTINUED];
  return CONTINUED_AFTER.find((known) => known === value);
}

export function continuedVariable(after: CopyAccess["continued"]): NodeJS.ProcessEnv {
  return after === undefined ? {} : { [CONTINUED]: after };
}
