import { isStringRecord } from "./launcher-files.js";

/** why: what a service file starts, in whichever form its manager keeps it. */
export interface SavedDaemon {
  readonly command: string;
  /** why: starts with the absolute path of the program Node runs. */
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

const ENV_PROGRAM = "/usr/bin/env";
// why: a LaunchDaemon's plist adds the account's own variables, which no other kind of service holds.
const ACCOUNT_VARIABLES: ReadonlySet<string> = new Set(["HOME", "USER"]);

function daemonOf(words: readonly unknown[], environment: unknown): SavedDaemon | undefined {
  const [command, ...args] = words.filter((word): word is string => typeof word === "string");
  return command === undefined || !isStringRecord(environment)
    ? undefined
    : { command, args, environment };
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** why: `json` is the plist as `plutil` converts it. */
export function savedInPlist(json: string): SavedDaemon | undefined {
  const plist = parsedJson(json) as
    | { readonly ProgramArguments?: unknown; readonly EnvironmentVariables?: unknown }
    | null
    | undefined;
  const words = Array.isArray(plist?.ProgramArguments) ? plist.ProgramArguments : [];
  const daemon = daemonOf(
    words[0] === ENV_PROGRAM ? words.slice(1) : words,
    plist?.EnvironmentVariables ?? {},
  );
  if (daemon === undefined) return undefined;
  const own = Object.entries(daemon.environment).filter(([name]) => !ACCOUNT_VARIABLES.has(name));
  return { ...daemon, environment: Object.fromEntries(own) };
}

export function savedInUnit(unit: string): SavedDaemon | undefined {
  const command = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "";
  const variables = [...unit.matchAll(/^Environment="([^=]+)=(.*)"$/gm)];
  return daemonOf(
    command.split(/\s+/).filter((word) => word !== ""),
    Object.fromEntries(variables.map(([, name = "", value = ""]) => [name, value])),
  );
}

/** why: `text` is the argument line of the task: Node and the supervisor in quotes, the daemon's own flags, then the supervisor's. */
export function savedInTask(text: string): SavedDaemon | undefined {
  const words = /--headless\s+"([^"]*)"\s+"([^"]*)"(.*?)\s--task\s/.exec(text);
  const encoded = /--environment\s+(\S+)/.exec(text)?.[1];
  if (words === null || encoded === undefined) return undefined;
  const flags = (words[3] ?? "").split(/\s+/).filter((flag) => flag !== "");
  return daemonOf(
    [words[1], words[2], ...flags],
    parsedJson(Buffer.from(encoded, "base64url").toString("utf8")),
  );
}
