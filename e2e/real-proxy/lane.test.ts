import { afterEach, describe, expect, it } from "vitest";

import { holdLoopbackPort, startOnFreePort } from "../helpers/port.js";
import { recordingRegistry } from "../helpers/recording-registry.js";
import { waitFor } from "../helpers/wait.js";
import { startGateway, startWorker } from "./lane.js";

// why: the real-proxy lane's daemons start from `startDaemon` in lane.ts, which copies `process.env` into theirs, so pointing the registry here shows whether the version check asks npm (#1885).
describe("the real-proxy lane's daemons", () => {
  let registry: Awaited<ReturnType<typeof recordingRegistry>> | undefined;
  const before = process.env.npm_config_registry;

  afterEach(async () => {
    if (before === undefined) delete process.env.npm_config_registry;
    else process.env.npm_config_registry = before;
    await registry?.close();
  });

  it("ask no npm registry for the latest Simlock, worker and gateway alike", async () => {
    registry = await recordingRegistry();
    process.env.npm_config_registry = registry.url;
    const paths = registry.paths;
    const { port, started: gateway } = await startOnFreePort((free) => startGateway(free));
    let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
    try {
      worker = await startWorker({ gatewayUrl: `ws://127.0.0.1:${port}`, token: "unused" });
      // why: npm boots and asks within a few seconds of the start, so a daemon that asks shows a path inside this window.
      await waitFor(() => paths.length >= 2, { timeout: 10_000 }).catch(() => undefined);
      expect(paths).toEqual([]);
    } finally {
      await worker?.dispose();
      await gateway.dispose();
    }
  });

  // why: a daemon that loses its port must reject with the code `startOnFreePort` retries on, whatever its start error says.
  it("a gateway start on a taken port rejects with EADDRINUSE", async () => {
    const holder = await holdLoopbackPort();
    try {
      await expect(startGateway(holder.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await holder.release();
    }
  }, 60_000);
});
