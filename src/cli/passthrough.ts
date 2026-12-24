import type { ChildProcess } from "node:child_process";
import { join } from "node:path";

import type { PassthroughCommand } from "../client/index.js";
import { continuedVariable } from "./npx.js";
import type { CopyAccess } from "./types.js";

/**
 * why: Runs a daemon-resolved `simlock simctl` / `simlock adb` command in this process's own
 * terminal.
 *
 * Inherited stdio, so a passthrough behaves exactly as the bare tool would: `adb shell`
 * stays interactive, `simctl io ... screenshot` writes where it was told to, and nothing
 * is buffered through this process. The scoped environment is layered over the CLI's own
 * rather than replacing it -- it carries only the scoping keys, and a tool spawned without
 * `PATH` or `ANDROID_HOME` would not find the SDK the daemon just pointed it at. The
 * daemon's keys win the merge: a caller with a stale `ANDROID_ADB_SERVER_PORT` already
 * exported would otherwise aim the command at whichever server that names.
 */
export async function spawnPassthrough(command: PassthroughCommand): Promise<number> {
  const { spawn } = await import("node:child_process");
  const child = spawn(command.command, [...command.args], {
    env: { ...process.env, ...command.env },
    stdio: "inherit",
  });
  // why: the real `simctl io recordVideo` finalizes its file on SIGINT only; SIGTERM kills it
  // unfinished (exit 143, no moov atom), so for it a SIGTERM reaches the tool as SIGINT.
  return untilClosed(child, {
    SIGTERM: command.args.includes("recordVideo") ? "SIGINT" : "SIGTERM",
  });
}

/** why: the installed copy goes on in this terminal in place of this one. A closed terminal is its to answer too, since it may have a change to finish. */
export async function runCopy(
  packageRoot: string,
  args: readonly string[],
  options: NonNullable<Parameters<CopyAccess["run"]>[2]> & { readonly env: NodeJS.ProcessEnv },
): Promise<number> {
  const { spawn } = await import("node:child_process");
  // why: Node stops reading a terminal one turn after it was let go, and a read under way would take the first keys.
  await new Promise((resolve) => setImmediate(resolve));
  const child = spawn(process.execPath, [join(packageRoot, "dist", "cli", "main.js"), ...args], {
    env: { ...options.env, ...continuedVariable(options.continued) },
    stdio: ["inherit", options.stdout === "stderr" ? 2 : "inherit", "inherit"],
  });
  return untilClosed(child, { SIGTERM: "SIGTERM", SIGHUP: "SIGHUP" });
}

async function untilClosed(
  child: ChildProcess,
  forwards: Readonly<Partial<Record<"SIGHUP" | "SIGTERM", NodeJS.Signals>>>,
): Promise<number> {
  const { constants } = await import("node:os");
  // why: inherited stdio does not carry a signal sent only to this process; without a
  // forward the CLI dies on SIGINT/SIGTERM and leaves the tool (a recordVideo that still has to
  // flush) running unattended. The CLI stays until the tool's own close decides the exit code.
  // why: with a terminal on stdin the tool shares our foreground process group, so Ctrl-C already
  // reaches it and a forwarded copy would be a second SIGINT, which makes recordVideo abandon its
  // file. The listener stays so Node's default does not kill the CLI before the tool has flushed.
  const forwardSigint = !process.stdin.isTTY;
  const signals = ["SIGINT", ...(Object.keys(forwards) as (keyof typeof forwards)[])] as const;
  const handlers = signals.map((signal) => {
    const handler = () => {
      if (signal !== "SIGINT") child.kill(forwards[signal]);
      else if (forwardSigint) child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  const detach = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  return new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    // why: a failed spawn emits close after error, so close alone detaches on every path.
    child.once("close", (code, signal) => {
      detach();
      // why: A child killed by a signal has no exit code; report it the way a shell does, so a
      // passthrough interrupted with ^C is distinguishable from one that simply failed.
      if (code !== null) resolve(code);
      else resolve(signal === null ? 1 : 128 + (constants.signals[signal] ?? 0));
    });
  });
}
