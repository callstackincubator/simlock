import { describe, expect, it } from "vitest";
import type { ComponentInstallInput } from "../admin/index.js";
import {
  buildFleet,
  connectWorker,
  GATEWAY_PREFIX,
  REQUEST,
  requestOptions,
} from "./test-fleet.js";
import { grantFixture, ScriptedWorkerClient } from "./test-support.js";

const DOWNLOADS_TIMEOUT_MS = 600_000;
const MISSING = { ...REQUEST, osVersion: "16.4" };

describe("FleetLeaseCoordinator installs a missing runtime for a lease request, then routes it (ADR 0115)", () => {
  it("asks one worker to install the exact version, lists the request as installing meanwhile, then grants it on the worker that lists the version", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "workers" } });
    const client = new ScriptedWorkerClient();
    directory.add("wrk_a", client);
    connectWorker(workers, "wrk_a", { downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS });
    const installs: ComponentInstallInput[] = [];
    let waitingDuringInstall: ReturnType<typeof coordinator.waitingRequests> = [];
    client.installComponentHandler = async (input, options) => {
      installs.push(input);
      options.onProgress?.({ stage: "waiting" });
      options.onProgress?.({ fraction: 0.5, stage: "downloading" });
      waitingDuringInstall = coordinator.waitingRequests();
      return {
        component: input.version,
        outcome: "installed",
        platform: input.platform,
        version: input.version,
      };
    };
    directory.onRefresh = (workerId) =>
      connectWorker(workers, workerId, {
        downloadsTimeoutMs: DOWNLOADS_TIMEOUT_MS,
        runtimes: ["26.0", "16.4"],
      });
    client.requestLeaseQueue.push({ grant: grantFixture(), kind: "grant" });
    const progress: unknown[] = [];

    const grant = await coordinator.request(
      MISSING,
      requestOptions({ allowDownload: true, onProgress: (update) => progress.push(update) }),
    );

    expect(installs).toEqual([
      {
        model: "iPhone 17",
        platform: "ios",
        requesterId: `${GATEWAY_PREFIX}agent-1`,
        version: "16.4",
      },
    ]);
    expect(waitingDuringInstall).toEqual([
      expect.objectContaining({ stage: "installing", workerId: "wrk_a" }),
    ]);
    expect(progress).toEqual([
      { component: "16.4", stage: "downloading", waiting: true },
      { component: "16.4", percent: 50, stage: "downloading", waiting: false },
    ]);
    expect(directory.catalogRefreshCalls).toEqual(["wrk_a"]);
    expect(grant.lease.worker?.id).toBe("wrk_a");
    expect(coordinator.waitingRequests()).toEqual([]);
  });
});
