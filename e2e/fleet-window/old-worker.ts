import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cli } from "../helpers/cli.js";
import type { OldTree } from "./old-build.js";

export interface OldWorker {
  readonly socketPath: string;
  /** why: the secret the daemon wrote at its start, which the socket's `hello` takes as the admin role. */
  adminToken(): Promise<string>;
  stop(): Promise<void>;
}

export interface OldWorkerOptions {
  readonly label: string;
  readonly token: string;
  readonly url: string;
  readonly models: readonly string[];
}

/**
 * why: the recorded release's own form of a worker's config. A change that breaks this form for the
 * current build keeps the previous form's writer here until the record moves past it, so a change to
 * the e2e helpers alone can never fail the lane.
 */
function oldWorkerConfig(options: OldWorkerOptions): Record<string, unknown> {
  return {
    update: { check: false },
    capabilities: { "agent-device": { enabled: false } },
    http: { enabled: false },
    warmPool: { refillDelayMs: 0 },
    memoryPressure: { enabled: false },
    limits: {
      maxRunning: 8,
      ios: { maxDevices: 8, maxRunning: 8 },
      android: { maxDevices: 8, maxRunning: 8 },
    },
    ramBudget: { iosBytesPerDevice: 1024 * 1024, androidBytesPerDevice: 1024 * 1024 },
    diskPressure: { freeBytesThreshold: 0 },
    gateway: { label: options.label, token: options.token, url: options.url },
  };
}

/** why: the recorded release's fake driver script form, written before the daemon starts so its first catalog report already shows the models. */
function oldDriverScript(models: readonly string[]): Record<string, unknown> {
  return { android: { knownModels: [...models], availableOsVersions: ["35"] } };
}

export async function startOldWorker(tree: OldTree, options: OldWorkerOptions): Promise<OldWorker> {
  const home = await mkdtemp(join(tmpdir(), "simlock-fleet-window-"));
  const script = join(home, "fake-driver-script.json");
  await writeFile(
    join(home, "config.json"),
    `${JSON.stringify(oldWorkerConfig(options), null, 2)}\n`,
  );
  await writeFile(script, `${JSON.stringify(oldDriverScript(options.models))}\n`);
  const env = {
    ...process.env,
    SIMLOCK_HOME: home,
    SIMLOCK_DRIVERS_MODULE: join(tree.root, "dist/e2e/index.js"),
    SIMLOCK_FAKE_DRIVER_SCRIPT: script,
    SIMLOCK_FAKE_DRIVER_LOG: join(home, "fake-driver-calls.jsonl"),
  };
  const entry = join(tree.root, "dist/cli/main.js");
  const stop = async () => {
    await cli(["daemon", "stop"], env, { entry, timeout: 60_000 }).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  };
  const started = await cli(["daemon", "start"], env, { entry, timeout: 120_000 });
  if (started.code !== 0) {
    await stop();
    throw new Error(
      `the old worker's daemon start exited ${String(started.code)}: ${started.stderr}`,
    );
  }
  return {
    socketPath: join(home, "daemon.sock"),
    adminToken: async () => (await readFile(join(home, "admin.token"), "utf8")).trim(),
    stop,
  };
}
