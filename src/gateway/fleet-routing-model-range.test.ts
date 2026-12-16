import { describe, expect, it } from "vitest";

import type { GatewayDownloads } from "../core/config/index.js";
import type { FleetLeaseCoordinator } from "./fleet-coordinator.js";
import { buildFleet, requestOptions } from "./test-fleet.js";
import { catalogFixture, ScriptedWorkerClient, statusFixture } from "./test-support.js";
import type { WorkerRegistry } from "./worker-registry.js";

type Entry = Parameters<typeof catalogFixture>[0][number];
type Ranges = Readonly<Record<string, { readonly min: string; readonly max?: string }>>;

/** why: #2529 proposes that a worker's catalog carry each model's OS range (`modelOsRanges`), the fact only its driver holds today; the field is added here so the test compiles before the contract has it. */
function withRanges(entry: Entry, modelOsRanges: Ranges): Entry {
  return Object.assign({}, entry, { modelOsRanges });
}

// why: as a worker with only Android 36 installed reports Pixel 9 (API 35 and up) and a model of range 24 to 33.
const ANDROID_36 = withRanges(
  {
    modelRuntimes: { "Old Phone": [], "Pixel 9": ["36"] },
    models: ["Pixel 9", "Old Phone"],
    platform: "android",
    runtimes: ["36"],
  },
  { "Old Phone": { max: "33", min: "24" }, "Pixel 9": { min: "35" } },
);
const IOS_26 = withRanges(
  { models: ["iPhone 17"], platform: "ios", runtimes: ["26.0"] },
  { "iPhone 17": { min: "26.0" } },
);

function connect(workers: WorkerRegistry, id: string, entries: readonly Entry[]): void {
  workers.connected(id, undefined, "0.3.0");
  workers.refresh(id, {
    capacity: statusFixture().capacity,
    catalog: catalogFixture(entries).platforms,
    devices: [],
    downloads: { policy: "on-request", timeoutMs: 600_000 },
    health: "running",
    leases: [],
    queueDepth: 0,
  });
}

// why: the refusal is worded in two parts of the decomposed coordinator (`assess`'s verdict, then the download policy), so the cases run through `FleetLeaseCoordinator.request`, the seam both sit behind.
describe("FleetLeaseCoordinator refuses a model whose OS range excludes the requested version (#2529)", () => {
  const PIXEL_9_AT_34 = { model: "Pixel 9", osVersion: "34", platform: "android" } as const;
  const PIXEL_9_NEEDS = "Pixel 9 needs Android 35 or newer";

  interface Row {
    readonly name: string;
    readonly request: Parameters<FleetLeaseCoordinator["request"]>[0];
    readonly allowDownload: boolean;
    readonly noWait: boolean;
    readonly downloads?: GatewayDownloads;
    /** why: after `Runtime missing for <platform> <version>: `. */
    readonly message: string;
  }
  const ROWS: readonly Row[] = [
    {
      allowDownload: false,
      message: PIXEL_9_NEEDS,
      name: "--no-wait",
      noWait: true,
      request: PIXEL_9_AT_34,
    },
    {
      allowDownload: false,
      message: PIXEL_9_NEEDS,
      name: "a request that may wait",
      noWait: false,
      request: PIXEL_9_AT_34,
    },
    {
      allowDownload: true,
      message: PIXEL_9_NEEDS,
      name: "--allow-download, policy never",
      noWait: false,
      request: PIXEL_9_AT_34,
    },
    {
      allowDownload: true,
      message: PIXEL_9_NEEDS,
      name: "--allow-download --no-wait, policy never",
      noWait: true,
      request: PIXEL_9_AT_34,
    },
    {
      allowDownload: true,
      downloads: { allow: { android: ">=36" }, policy: "allowlist" },
      message: PIXEL_9_NEEDS,
      name: "--allow-download, an allowlist that leaves the level out",
      noWait: false,
      request: PIXEL_9_AT_34,
    },
    {
      allowDownload: true,
      downloads: { policy: "workers" },
      message: PIXEL_9_NEEDS,
      name: "--allow-download --no-wait, policy workers",
      noWait: true,
      request: PIXEL_9_AT_34,
    },
    {
      allowDownload: false,
      message: "Old Phone needs Android 33 or older",
      name: "a level above the model's range",
      noWait: true,
      request: { model: "Old Phone", osVersion: "34", platform: "android" },
    },
    {
      allowDownload: true,
      message: "iPhone 17 needs iOS 26.0 or newer",
      name: "an iOS version below the model's range, --allow-download, policy never",
      noWait: false,
      request: { model: "iPhone 17", osVersion: "18.4", platform: "ios" },
    },
  ];

  it.each(ROWS)(
    "answers $name with the model's range, offers no install, and asks no worker anything",
    async ({ allowDownload, downloads, message, noWait, request }) => {
      const { coordinator, directory, workers } = buildFleet({
        downloads: downloads ?? { policy: "never" },
      });
      const client = new ScriptedWorkerClient();
      for (const id of ["wrk_a", "wrk_b"]) directory.add(id, client);
      connect(workers, "wrk_a", [ANDROID_36, IOS_26]);
      connect(workers, "wrk_b", [ANDROID_36, IOS_26]);

      const refused = await coordinator
        .request(request, requestOptions({ allowDownload, noWait }))
        .catch((caught: unknown) => caught);

      expect(refused).toMatchObject({
        code: "RUNTIME_MISSING",
        details: {
          downloadable: false,
          osVersion: request.osVersion,
          platform: request.platform,
          reason: "not-served",
        },
        message: `Runtime missing for ${request.platform} ${request.osVersion}: ${message}`,
      });
      expect((refused as Error).message).not.toContain("component install");
      expect(client.calls).toEqual([]);
    },
  );

  it("names in its install command the worker whose range admits the level, not the first worker in id order", async () => {
    const { coordinator, directory, workers } = buildFleet({ downloads: { policy: "never" } });
    const client = new ScriptedWorkerClient();
    for (const id of ["wrk_a", "wrk_b"]) directory.add(id, client);
    connect(workers, "wrk_a", [ANDROID_36]);
    connect(workers, "wrk_b", [withRanges(ANDROID_36, { "Pixel 9": { min: "30" } })]);

    const refused = await coordinator
      .request(PIXEL_9_AT_34, requestOptions({ allowDownload: true }))
      .catch((caught: unknown) => caught);

    expect(refused).toMatchObject({
      code: "RUNTIME_MISSING",
      details: { downloadable: false, reason: "gateway-policy" },
      message:
        "Runtime missing for android 34: this gateway does not let lease requests start installs; " +
        "an operator can install it with: simlock --gateway component install android 34 --worker wrk_b",
    });
    expect(client.calls).toEqual([]);
  });
});
