import { afterEach, describe, expect, it } from "vitest";

import {
  freeLoopbackPort,
  setGatewayPort,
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
    const set = await setGatewayPort(beside, await freeLoopbackPort());
    expect(set.code, set.stderr).toBe(0);
    const started = await beside.cli(["--gateway", "daemon", "start"]);
    expect(started.code, started.stderr).toBe(0);
    const paths = registry.paths;
    // why: the check starts with the daemon; npm boots and asks within a few seconds, so a lane daemon that asks shows a path well inside this window.
    await waitFor(() => paths.length >= 3, { timeout: 10_000 }).catch(() => undefined);

    expect(paths).toEqual([]);
  });
});
