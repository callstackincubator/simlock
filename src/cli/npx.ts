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
/** why: what npm says of the run under way. */
const OF_THIS_RUN =
  /^(?:npm_(?!config_).*|npm_config_(?:call|global_prefix|include_workspace_root|init_module|local_prefix|node_gyp|npm_version|package|user_agent|workspaces?|yes)|INIT_CWD|COLOR)$/i;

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

/** why: npm puts its folders in front, the last of them for `node-gyp`. A script may have put one of its own between them, which stays. */
function withoutNpmFolders(path: string): string {
  const separator = process.platform === "win32" ? ";" : ":";
  const folders = path.split(separator);
  const last = folders.findLastIndex((folder) => NODE_GYP_BIN.test(folder));
  return folders
    .filter((folder, at) => at > last || !(NPM_BIN.test(folder) || NODE_GYP_BIN.test(folder)))
    .join(separator);
}

/**
 * why: npm also hands down the folders and files it worked out for itself, as if they were settings.
 * They belong to the Node that ran it, which is not always the one that runs setup. A person's own
 * value differs from them, and stays: an install must follow it.
 */
function workedOut(env: NodeJS.ProcessEnv): Readonly<Record<string, (value: string) => boolean>> {
  const { DESTDIR = "", npm_config_global_prefix: prefix, npm_node_execpath: node = "" } = env;
  const windows = process.platform === "win32";
  const { dirname, join } = windows ? win32 : posix;
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const beside = windows ? dirname(node) : join(DESTDIR, dirname(dirname(node)));
  const isInEtc = (value: string) => prefix !== undefined && dirname(value) === join(prefix, "etc");
  return {
    npm_config_prefix: (value) => value === beside,
    npm_config_globalconfig: isInEtc,
    npm_config_global_ignore_file: isInEtc,
    npm_config_userconfig: (value) => value === join(home, ".npmrc"),
    npm_config_cache: (value) =>
      value === (windows ? join(env.LOCALAPPDATA ?? "", "npm-cache") : join(home, ".npm")),
    // why: npm names the editor it would open when the person names none.
    editor: (value) => value === "vi" || /\\notepad\.exe$/i.test(value),
    npm_config_noproxy: (value) => ["", env.NO_PROXY, env.no_proxy].includes(value),
  };
}

/** why: the environment the person has without npm's run around it. Outside of npm nothing changes. */
export function withoutNpm(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { npm_node_execpath: node } = env;
  if (node === undefined) return { ...env };
  const own = workedOut(env);
  return Object.fromEntries(
    Object.entries(env)
      .filter(
        ([name, value = ""]) =>
          !OF_THIS_RUN.test(name) &&
          own[name.toLowerCase()]?.(value) !== true &&
          !(name === "NODE" && value === node),
      )
      .map(([name, value]) => [
        name,
        /^path$/i.test(name) && value !== undefined ? withoutNpmFolders(value) : value,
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
