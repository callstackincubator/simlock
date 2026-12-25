import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { Socket } from "node:net";
import { createInterface } from "node:readline";

import type { DaemonRole } from "./paths.js";

interface LaunchBase {
  readonly entry: string;
  readonly role: DaemonRole;
  readonly pid: number;
  readonly simlockHome: string;
  readonly logPath: string;
}

/** why: ADR 0042: install `to` over `from`, then start the role's daemon again, rolling back when it does not start. */
export interface UpdateLaunch extends LaunchBase {
  readonly restart?: undefined;
  readonly from: string;
  readonly to: string;
  /** why: ADR 0125 §10: a gateway's updater also stops, backs up and starts the worker of its install. */
  readonly withWorker?: boolean;
  /** why: ADR 0147 §2: the hash our workflow signed, in hex, which the downloaded package must have. Absent when the check is off. */
  readonly sha512?: string;
}

/** why: ADR 0099 §6: stop, wait and start again; no version, no install. */
export interface RestartLaunch extends LaunchBase {
  readonly restart: true;
}

export type UpdaterLaunch = UpdateLaunch | RestartLaunch;

export interface LaunchedUpdater {
  readonly lines: AsyncIterable<string>;
  readonly exited: Promise<number | null>;
}

export interface UpdaterLauncher {
  launch(options: UpdaterLaunch): Promise<LaunchedUpdater>;
}

export class NodeUpdaterLauncher implements UpdaterLauncher {
  async launch(options: UpdaterLaunch): Promise<LaunchedUpdater> {
    await mkdir(dirname(options.logPath), { recursive: true });
    const log = await open(options.logPath, "a", 0o600);
    try {
      const child = spawn(
        process.execPath,
        [
          options.entry,
          ...(options.restart === true
            ? ["--restart"]
            : ["--from", options.from, "--to", options.to]),
          ...(options.restart !== true && options.sha512 !== undefined
            ? ["--sha512", options.sha512]
            : []),
          "--pid",
          String(options.pid),
          ...(options.role === "gateway" ? ["--gateway"] : []),
          ...(options.restart !== true && options.withWorker === true ? ["--with-worker"] : []),
        ],
        {
          detached: true,
          env: { ...process.env, SIMLOCK_HOME: options.simlockHome },
          stdio: ["ignore", "pipe", log.fd],
          // why: on Windows a detached child gets a console window of its own, and closing it ends the update.
          windowsHide: true,
        },
      );
      const exited = new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
      if (child.stdout === null) throw new Error("the updater has no stdout pipe");
      // why: the updater waits for this process to exit, so its pipe must not keep the event loop alive.
      if (child.stdout instanceof Socket) child.stdout.unref();
      return { lines: createInterface({ input: child.stdout }), exited };
    } finally {
      await log.close();
    }
  }
}

export class FakeUpdaterLauncher implements UpdaterLauncher {
  readonly launches: UpdaterLaunch[] = [];
  readonly #lines: string[] = [];
  #exit: number | null = 0;

  constructor(script: { readonly lines?: readonly string[]; readonly exit?: number | null } = {}) {
    this.#lines.push(...(script.lines ?? []));
    this.#exit = script.exit === undefined ? 0 : script.exit;
  }

  async launch(options: UpdaterLaunch): Promise<LaunchedUpdater> {
    this.launches.push(options);
    const lines = [...this.#lines];
    return {
      lines: (async function* (): AsyncGenerator<string> {
        yield* lines;
      })(),
      exited: Promise.resolve(this.#exit),
    };
  }
}
