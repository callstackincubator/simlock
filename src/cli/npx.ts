// why: npm starts a command with variables and `PATH` entries of its own. They tell an `npx simlock`
// from every other start, and none of them may reach what setup leaves behind.
import type { CopyAccess } from "./types.js";

const CONTINUED = "SIMLOCK_SETUP_CONTINUED";
const CONTINUED_AFTER = ["installed", "updated", "present"] as const;
/** why: npm 11 and later quote the command's name. */
const RUNS_SIMLOCK = /^(["']?)simlock\1(?:\s|$)/;
const NPM_BIN = /[\\/]node_modules[\\/]\.bin[\\/]?$/;
const NODE_GYP_BIN = /[\\/]run-script[\\/]lib[\\/]node-gyp-bin[\\/]?$/;
/** why: what npm says of the run under way. Its other `npm_config_` variables are the person's own settings, which an install must follow. */
const OF_THIS_RUN =
  /^(?:npm_(?!config_).*|npm_config_(?:call|global_prefix|include_workspace_root|init_module|local_prefix|node_gyp|npm_version|package|user_agent|workspaces?|yes)|INIT_CWD)$/i;
/** why: these name the folders of the Node whose npm ran, which is not always the Node that runs setup. */
const OF_THAT_NODE = /^npm_config_(?:global_ignore_file|globalconfig|prefix)$/i;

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

/** why: the environment the person has without npm's run around it. Outside of npm nothing changes. */
export function withoutNpm(env: NodeJS.ProcessEnv, nodePath: string): NodeJS.ProcessEnv {
  const { npm_node_execpath: npmNode } = env;
  const isOtherNode = npmNode !== undefined && npmNode !== nodePath;
  return Object.fromEntries(
    Object.entries(env)
      .filter(
        ([name, value]) =>
          !OF_THIS_RUN.test(name) &&
          !(isOtherNode && OF_THAT_NODE.test(name)) &&
          !(name === "NODE" && value === npmNode),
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
