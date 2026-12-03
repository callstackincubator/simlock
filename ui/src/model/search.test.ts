import { describe, expect, it } from "vitest";

import { leaseRows, type LeaseRecord } from "./leases";
import { buildResults, groupStatuses, searchGroups } from "./search";
import { type WaitingRequest, waitingTable } from "./waiting";
import type { WorkerDevice, WorkerView } from "./workers";

const NOW = Date.parse("2026-10-02T12:00:00Z");

const PAGES = [
  { label: "Overview", path: "/" },
  { label: "Inbox", path: "/inbox" },
  { label: "Fleet", path: "/fleet" },
  { label: "Leases", path: "/leases" },
  { label: "Queue", path: "/queue" },
  { label: "Activity", path: "/activity" },
  { label: "Usage", path: "/usage" },
] as const;

function worker(id: string, label: string, overrides: Partial<WorkerView> = {}): WorkerView {
  return {
    catalog: [],
    connection: "connected",
    devices: [],
    drained: false,
    id,
    label,
    lastSeenAt: NOW,
    leases: [],
    ...overrides,
  };
}

const PHONE = {
  id: "dev_1",
  mode: "full",
  physical: false,
  servesDefaultMode: true,
  spec: { model: "iPhone 17 Pro", osVersion: "26.0", physical: false, platform: "ios" },
  state: "leased",
} as const;

const LEASE = {
  deviceId: "dev_1",
  grantedAt: NOW - 600_000,
  id: "lse_1",
  requesterId: "agent-1",
  ttlDeadline: NOW + 600_000,
  ttlMs: 900_000,
  workerId: "wrk_2",
} as unknown as LeaseRecord;

const REQUEST = {
  createdAt: NOW - 60_000,
  id: "req_1",
  requesterId: "waiter",
  spec: { model: "iPhone 17 Pro", platform: "ios" },
  stage: "queued",
} as unknown as WaitingRequest;

function search(
  typed: string,
  options: {
    readonly workers?: readonly WorkerView[];
    readonly mode?: "gateway" | "worker";
  } = {},
): string[] {
  const workers = options.workers ?? [
    worker("wrk_2", "mac-studio-2", { devices: [PHONE] }),
    worker("wrk_3", "mac-mini-3", { drained: true }),
  ];
  const results = buildResults({
    leases: leaseRows({ leases: [LEASE], now: NOW, tokens: [], workers }),
    mode: options.mode ?? "gateway",
    pages: PAGES,
    requests: waitingTable([REQUEST], workers, NOW).rows,
    workers,
  });
  return searchGroups(results, typed).flatMap((group) =>
    group.results.map((result) => `${group.name}: ${result.label}`),
  );
}

// why: the filter and its order are pure logic with many cases.
describe("the search results", () => {
  it("gives, for every row of the table in the spec, the results it lists", () => {
    expect(search("")).toEqual(PAGES.map((page) => `Pages: ${page.label}`));
    expect(search("fleet")).toEqual(["Pages: Fleet"]);
    expect(search("mac-studio-2")).toEqual([
      "Workers: mac-studio-2",
      "Devices: iPhone 17 Pro · mac-studio-2",
      "Actions: Drain — mac-studio-2",
    ]);
    expect(search("agent-1")).toEqual([
      "Leases: agent-1 · iPhone 17 Pro",
      "Actions: Release lease — agent-1 · iPhone 17 Pro",
    ]);
    expect(search("DRAIN")).toEqual(["Actions: Drain — mac-studio-2"]);
    expect(search("zzz")).toEqual([]);
    expect(search("drain", { mode: "worker" })).toEqual([]);

    const both = [worker("wrk_20", "mac-studio-20"), worker("wrk_2", "mac-studio-2")];
    expect(search("drain mac-studio-2", { workers: both })).toEqual([
      "Actions: Drain — mac-studio-2",
      "Actions: Drain — mac-studio-20",
    ]);
  });
});

describe("a labelled lease in the search", () => {
  it("reads `<label> · <holder> · <model>` and is found by its label", () => {
    const labelled = { ...LEASE, label: "feature-x" } as LeaseRecord;
    const workers = [worker("wrk_2", "mac-studio-2", { devices: [PHONE] })];
    const results = buildResults({
      leases: leaseRows({ leases: [labelled], now: NOW, tokens: [], workers }),
      mode: "gateway",
      pages: PAGES,
      requests: [],
      workers,
    });
    const found = (typed: string) =>
      searchGroups(results, typed)
        .filter((group) => group.name === "Leases")
        .flatMap((group) => group.results.map((result) => result.label));
    expect(found("feature")).toEqual(["feature-x · agent-1 · iPhone 17 Pro"]);
    expect(found("feature-x")).toEqual(["feature-x · agent-1 · iPhone 17 Pro"]);
  });
});

describe("the phone actions in the search", () => {
  const IDLE_PHONE: WorkerDevice = {
    driverDeviceId: "00008110-001A",
    id: "dev_phone",
    physical: true,
    servesDefaultMode: true,
    spec: { model: "iPhone 15", osVersion: "18.5", physical: true, platform: "ios" },
    state: "ready",
  } as unknown as WorkerDevice;

  it("offers Enrol phone… and an idle phone's Remove phone on a worker, and neither on a gateway or before the mode is known", () => {
    const workers = [worker("wrk_1", "mac-studio-01", { devices: [IDLE_PHONE, PHONE] })];
    const found = (mode: "gateway" | "worker" | undefined) =>
      buildResults({ leases: [], mode, pages: PAGES, requests: [], workers })
        .filter((result) => result.group === "Actions")
        .map((result) => result.label);
    expect(found("worker")).toEqual([
      "Enrol phone… — mac-studio-01",
      "Remove phone — iPhone 15 · mac-studio-01",
    ]);
    expect(found("gateway")).toEqual(["Drain — mac-studio-01"]);
    expect(found(undefined)).toEqual([]);
  });
});

describe("the update actions in the search", () => {
  it("offers Update… for a worker behind the latest and Update now for one that waits, as its menu does", () => {
    const behind = worker("wrk_2", "mac-studio-2", { latestVersion: "0.4.0", version: "0.3.0" });
    const waiting = worker("wrk_3", "mac-mini-3", {
      latestVersion: "0.4.0",
      update: {
        forced: false,
        from: "0.3.0",
        leases: 1,
        stage: "waiting",
        startedAt: 1,
        to: "0.4.0",
      },
      version: "0.3.0",
    });
    const current = worker("wrk_4", "mac-pro-4", { latestVersion: "0.3.0", version: "0.3.0" });
    expect(search("update", { workers: [behind, waiting, current] })).toEqual([
      "Actions: Update now — mac-mini-3",
      "Actions: Update… — mac-studio-2",
    ]);
    expect(search("update", { mode: "worker", workers: [behind] })).toEqual([]);
  });
});

describe("a group that is still loading", () => {
  it("lists no results, so Actions and Leases appear only once every read has settled", () => {
    const workers = [worker("wrk_2", "mac-studio-2", { devices: [PHONE] })];
    const results = buildResults({
      leases: leaseRows({ leases: [LEASE], now: NOW, tokens: [], workers }),
      mode: "gateway",
      pages: PAGES,
      requests: waitingTable([REQUEST], workers, NOW).rows,
      workers,
    });
    const groups = searchGroups(
      results,
      "mac-studio-2",
      groupStatuses({
        leases: "ready",
        requests: "loading",
        tokens: "loading",
        workers: "ready",
      }),
    );
    expect(groups.map((group) => [group.name, group.note, group.results.length])).toEqual([
      ["Workers", undefined, 1],
      ["Devices", undefined, 1],
      ["Leases", "Loading…", 0],
      ["Requests", "Loading…", 0],
      ["Actions", "Loading…", 0],
    ]);
  });
});

describe("the order inside a group", () => {
  it("lists results whose typed words are whole label words first, then the rest, each by label", () => {
    const workers = [
      worker("wrk_a", "mac-zed"),
      worker("wrk_b", "zeta mac"),
      worker("wrk_c", "mac-b"),
      worker("wrk_d", "mac-a"),
    ];
    expect(search("mac", { workers }).filter((line) => line.startsWith("Workers:"))).toEqual([
      "Workers: zeta mac",
      "Workers: mac-a",
      "Workers: mac-b",
      "Workers: mac-zed",
    ]);
  });
});
