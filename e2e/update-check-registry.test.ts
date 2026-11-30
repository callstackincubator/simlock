import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  setGatewayPort,
  startOnFreePort,
  waitFor,
  withDaemon,
  withHttpDaemon,
} from "./helpers/index.js";
import { recordingRegistry } from "./helpers/recording-registry.js";

describe("the e2e lane's daemons", () => {
  let registry: Awaited<ReturnType<typeof recordingRegistry>> | undefined;

  afterEach(async () => {
    await registry?.close();
  });

  it("ask no npm registry for the latest Simlock, worker and gateway alike", async () => {
    registry = await recordingRegistry();
    const extraEnv = { npm_config_registry: registry.url };

    await withDaemon({ extraEnv });
    await withHttpDaemon((port) => ({
      configOverrides: { http: { enabled: true, host: "127.0.0.1", port } },
      driver: "none",
      extraEnv,
      role: "gateway",
    }));
    // why: a gateway started beside a worker env reads a config no seed wrote, the path the folder tests take.
    const beside = await withDaemon({ extraEnv, mode: "auto" });
    // why: the gateway beside a worker is no env of its own, so nothing tears it down but this test.
    try {
      await startOnFreePort(async (port) => {
        const set = await setGatewayPort(beside, port);
        expect(set.code, set.stderr).toBe(0);
        const started = await beside.cli(["--gateway", "daemon", "start"]);
        if (started.code === 0) return;
        // why: the start's stderr rarely names the lost port, but the gateway's log does; `startOnFreePort` retries on the code.
        const log = await readFile(join(beside.home, "gateway", "daemon.log"), "utf8").catch(
          () => "",
        );
        throw Object.assign(new Error(started.stderr), {
          code: log.includes("EADDRINUSE") ? "EADDRINUSE" : undefined,
        });
      });
      const paths = registry.paths;
      // why: the check starts with the daemon; npm boots and asks within a few seconds, so a lane daemon that asks shows a path well inside this window.
      await waitFor(() => paths.length >= 3, { timeout: 10_000 }).catch(() => undefined);

      expect(paths).toEqual([]);
    } finally {
      await beside.cli(["--gateway", "daemon", "stop"]);
    }
  });
});
