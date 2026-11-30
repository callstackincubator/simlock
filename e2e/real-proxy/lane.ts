import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cli, type CliResult } from "../helpers/cli.js";
import { REPO_ROOT } from "../helpers/repo-root.js";
import { waitFor } from "../helpers/wait.js";

export const PROXY_URL = "http://127.0.0.1:4180";
// why: oauth2-proxy.yaml names this port as its upstream, so the lane's spec keeps it; a test of the daemons alone passes its own.
const GATEWAY_PORT = 4700;
export const ISSUER = "http://127.0.0.1:5556/dex";
const CLIENT_ID = "simlock-real-proxy";
export const ALICE = { email: "alice@example.test", password: "password" } as const;

export interface LaneDaemon {
  readonly cli: (args: readonly string[]) => Promise<CliResult>;
  dispose(): Promise<void>;
}

const FAKE_DRIVER_MODULE = join(REPO_ROOT, "dist/e2e/index.js");

// why: fake devices use no real memory, so a nominal budget keeps the RAM gate from refusing
// a lease on a small runner; the lane's worker only has to join, but the config must be valid.
const FAKE_CAPACITY = {
  limits: {
    maxRunning: 8,
    ios: { maxDevices: 8, maxRunning: 8 },
    android: { maxDevices: 8, maxRunning: 8 },
  },
  ramBudget: { iosBytesPerDevice: 1024 * 1024, androidBytesPerDevice: 1024 * 1024 },
};

// why: the daemon's version check runs `npm view simlock@latest` at every start, and a lane daemon must not ask the registry (#1885).
async function startDaemon(
  mode: "worker" | "gateway",
  config: Readonly<Record<string, unknown>>,
): Promise<LaneDaemon> {
  const home = await mkdtemp(join(tmpdir(), "simlock-real-proxy-"));
  const dataDirectory = mode === "gateway" ? join(home, "gateway") : home;
  const gatewayFlag = mode === "gateway" ? ["--gateway"] : [];
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(
    join(dataDirectory, "config.json"),
    JSON.stringify({ ...config, update: { check: false } }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SIMLOCK_HOME: home,
    ...(mode === "worker"
      ? {
          SIMLOCK_DRIVERS_MODULE: FAKE_DRIVER_MODULE,
          SIMLOCK_FAKE_DRIVER_LOG: join(home, "fake-driver-calls.jsonl"),
          SIMLOCK_FAKE_DRIVER_SCRIPT: join(home, "fake-driver-script.json"),
        }
      : {}),
  };
  const socketPath = join(dataDirectory, "daemon.sock");
  const dispose = async () => {
    await cli([...gatewayFlag, "daemon", "stop"], env).catch(() => undefined);
    await waitFor(() => !existsSync(socketPath), { timeout: 10_000 }).catch(() => undefined);
    await rm(home, { force: true, recursive: true });
  };
  try {
    const started = await cli([...gatewayFlag, "daemon", "start"], env, { timeout: 30_000 });
    if (started.code !== 0) throw new Error(`daemon start failed: ${started.stderr}`);
  } catch (error: unknown) {
    // why: the start's own error rarely names the lost port, but the daemon's log does; `startOnFreePort` retries on the code.
    const log = await readFile(join(dataDirectory, "daemon.log"), "utf8").catch(() => "");
    await dispose();
    if (log.includes("EADDRINUSE") && error instanceof Error) {
      throw Object.assign(error, { code: "EADDRINUSE" });
    }
    throw error;
  }
  return { cli: (args) => cli([...gatewayFlag, ...args], env), dispose };
}

export async function startGateway(port: number = GATEWAY_PORT): Promise<LaneDaemon> {
  const gateway = await startDaemon("gateway", {
    http: {
      enabled: true,
      host: "127.0.0.1",
      port,
      proxyAuth: {
        audience: CLIENT_ID,
        header: "x-id-token",
        issuer: ISSUER,
        jwksUrl: `${ISSUER}/keys`,
      },
    },
  });
  try {
    await waitFor(
      async () => {
        try {
          return (await fetch(`http://127.0.0.1:${port}/v1/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { label: "gateway HTTP listener" },
    );
  } catch (error: unknown) {
    await gateway.dispose();
    throw error;
  }
  return gateway;
}

export async function startWorker(join_: {
  readonly gatewayUrl: string;
  readonly token: string;
}): Promise<LaneDaemon> {
  return startDaemon("worker", {
    ...FAKE_CAPACITY,
    gateway: { label: "real-proxy-worker", token: join_.token, url: join_.gatewayUrl },
  });
}
