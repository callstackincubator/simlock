// why: a node names its implementer as a thunk instead of an import, so `simlock <node>` loads
// its module and nothing else; a parent whose children share one implementation points them at
// one `load` (the ESM cache makes the repeat free) and hands the consumed words down as `path`,
// so a parent branches without its module ever being imported by the router.
import type { DaemonFlag } from "../ports/service/index.js";
import type { CliEnvironment } from "./types.js";

export interface CommandContext {
  /** why: the whole command line, for a command that goes on in another copy of Simlock. */
  readonly argv: readonly string[];
  readonly path: readonly string[];
  readonly environment: CliEnvironment;
  /** why: already read, whichever of `--token`, `--token -` and `--token-file` named it. */
  readonly token: string | undefined;
  /** why: `--url`, else `SIMLOCK_URL`; `simlock tunnel` reads it even with `--local`, as it always has. */
  readonly url: string | undefined;
  /** why: `--url` alone, so a printed follow-up command repeats a flag the caller gave and leaves `SIMLOCK_URL` to the shell that holds it. */
  readonly urlFlag: string | undefined;
  readonly daemonFlag: DaemonFlag;
  /** why: `--allow-insecure-http` and the variable's raw value, for `simlock tunnel`, which checks `SIMLOCK_URL` even with `--local`. */
  readonly allowInsecureHttpFlag: boolean;
  readonly allowInsecureHttpVariable: string | undefined;
}

export interface CommandModule {
  run(argv: readonly string[], context: CommandContext): Promise<number>;
  /** why: a command that reads stdin itself names the form of it that does, so `--token -` is refused before a byte is taken. */
  stdinReader?(argv: readonly string[], path: readonly string[]): string | undefined;
}

export interface CommandNode {
  readonly name: string;
  readonly load: () => Promise<CommandModule>;
  readonly children?: readonly CommandNode[];
}

export async function resolveCommand(
  nodes: readonly CommandNode[],
  argv: readonly string[],
): Promise<
  | {
      readonly module: CommandModule;
      readonly path: readonly string[];
      readonly rest: readonly string[];
    }
  | undefined
> {
  let matching: CommandNode | undefined = nodes.find((node) => node.name === argv[0]);
  if (matching === undefined) return undefined;
  const path: string[] = [matching.name];
  for (;;) {
    const child: CommandNode | undefined = matching.children?.find(
      (candidate) => candidate.name === argv[path.length],
    );
    if (child === undefined) break;
    matching = child;
    path.push(child.name);
  }
  return { module: await matching.load(), path, rest: argv.slice(path.length) };
}

const daemonModule = () => import("./commands/daemon.js");
const deviceModule = () => import("./commands/device.js");
const configModule = () => import("./commands/config.js");
const leaseModule = () => import("./commands/lease.js");
const tokenModule = () => import("./commands/token.js");
const workerModule = () => import("./commands/worker.js");
const componentModule = () => import("./commands/component.js");
const baselineModule = () => import("./commands/baseline.js");
const alertsModule = () => import("./commands/alerts.js");
const filesModule = () => import("./commands/files.js");
const updateModule = () => import("./commands/update.js");
const warmModule = () => import("./commands/warm.js");

export const COMMANDS: readonly CommandNode[] = [
  {
    name: "lease",
    load: leaseModule,
    children: [
      { name: "renew", load: leaseModule },
      { name: "handover", load: leaseModule },
    ],
  },
  { name: "release", load: () => import("./commands/release.js") },
  { name: "status", load: () => import("./commands/status.js") },
  {
    name: "update",
    load: updateModule,
    children: [
      { name: "status", load: updateModule },
      { name: "pause", load: updateModule },
      { name: "resume", load: updateModule },
      { name: "now", load: updateModule },
    ],
  },
  { name: "list", load: () => import("./commands/list.js") },
  { name: "catalog", load: () => import("./commands/catalog.js") },
  { name: "cleanup", load: () => import("./commands/cleanup.js") },
  { name: "doctor", load: () => import("./commands/doctor.js") },
  { name: "nuke", load: () => import("./commands/nuke.js") },
  { name: "warm", load: warmModule, children: [{ name: "forget", load: warmModule }] },
  { name: "seed", load: () => import("./commands/seed.js") },
  { name: "events", load: () => import("./commands/events.js") },
  { name: "stats", load: () => import("./commands/stats.js") },
  {
    name: "daemon",
    load: daemonModule,
    children: [
      { name: "start", load: daemonModule },
      { name: "stop", load: daemonModule },
      { name: "restart", load: daemonModule },
      { name: "status", load: daemonModule },
      { name: "logs", load: daemonModule },
      { name: "install", load: daemonModule },
      { name: "uninstall", load: daemonModule },
    ],
  },
  {
    name: "config",
    load: configModule,
    children: [
      { name: "get", load: configModule },
      { name: "set", load: configModule },
    ],
  },
  { name: "whoami", load: () => import("./commands/whoami.js") },
  {
    name: "token",
    load: tokenModule,
    children: [
      { name: "create", load: tokenModule },
      { name: "list", load: tokenModule },
      { name: "revoke", load: tokenModule },
    ],
  },
  {
    name: "worker",
    load: workerModule,
    children: [
      { name: "list", load: workerModule },
      { name: "drain", load: workerModule },
      { name: "undrain", load: workerModule },
      { name: "remove", load: workerModule },
    ],
  },
  { name: "alerts", load: alertsModule, children: [{ name: "test", load: alertsModule }] },
  {
    name: "component",
    load: componentModule,
    children: [
      { name: "install", load: componentModule },
      { name: "list", load: componentModule },
      { name: "remove", load: componentModule },
    ],
  },
  {
    name: "baseline",
    load: baselineModule,
    children: [
      { name: "save", load: baselineModule },
      { name: "list", load: baselineModule },
      { name: "remove", load: baselineModule },
    ],
  },
  {
    name: "device",
    load: deviceModule,
    children: [
      { name: "add", load: deviceModule },
      { name: "remove", load: deviceModule },
      { name: "allow-camera", load: deviceModule },
    ],
  },
  { name: "simctl", load: () => import("./commands/passthrough.js") },
  { name: "adb", load: () => import("./commands/passthrough.js") },
  { name: "rotate", load: () => import("./commands/rotate.js") },
  { name: "tunnel", load: () => import("./commands/tunnel.js") },
  {
    name: "files",
    load: filesModule,
    children: [
      { name: "put", load: filesModule },
      { name: "get", load: filesModule },
      { name: "list", load: filesModule },
      { name: "rm", load: filesModule },
    ],
  },
  { name: "mcp", load: () => import("./commands/mcp.js") },
  { name: "instructions", load: () => import("./commands/instructions.js") },
  { name: "setup", load: () => import("./commands/setup.js") },
];
