import { spawn } from "node:child_process";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Socket } from "node:net";
import { createInterface } from "node:readline";

import type { DaemonRole } from "./paths.js";
import { restartRecordPath } from "./restart-record.js";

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
          "--pid",
          String(options.pid),
          ...(options.role === "gateway" ? ["--gateway"] : []),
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
      if (child.pid !== undefined) {
        // why: written before the daemon answers the restart, so a `daemon stop` sent right after it finds the updater; one that cannot be written must not fail an updater already running, which tries again itself.
        await writeFile(restartRecordPath(dirname(options.logPath), child.pid), "", {
          mode: 0o600,
        }).catch(() => undefined);
      }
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
