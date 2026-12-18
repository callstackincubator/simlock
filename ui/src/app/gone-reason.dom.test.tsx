import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderConsole, type Routes } from "../test/console";
import { device, event, lease, leaseDetails, worker } from "../test/fixtures";

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

const IDLE = "The lease ended: its device was not used for the worker's idle limit.";

interface Row {
  readonly page: string;
  readonly mode: "gateway" | "worker";
  readonly path: string;
  // why: what the page shows while the row is listed, so the test starts from a page that has it.
  readonly before: () => Promise<HTMLElement>;
  readonly where: () => HTMLElement;
  readonly gone: string;
  readonly name: string;
  // why: the payload's reason or initiator, named in the test's title.
  readonly cause: string;
  readonly payload: Record<string, unknown>;
  readonly says: string;
}

// why: the initiators with words of their own, and two the console has none for, as the streaming
// page of a worker's single host says them.
const DELETED_WORDS: readonly { readonly initiator: string; readonly says: string }[] = [
  { initiator: "doctor", says: "The device was deleted because it was missing." },
  { initiator: "nuke", says: "The device was deleted by nuke." },
  {
    initiator: "baseline-save",
    says: "The device was deleted after a baseline was saved from it.",
  },
  {
    initiator: "baseline-remove",
    says: "The device was deleted because the baseline it was made from was removed.",
  },
  {
    initiator: "baseline-replaced",
    says: "The device was deleted because a newer version of its baseline replaced the one it was made from.",
  },
  { initiator: "cleanup-reaper", says: "The device was deleted." },
  { initiator: "an-initiator-from-a-newer-daemon", says: "The device was deleted." },
];

const ROWS: readonly Row[] = [
  ...DELETED_WORDS.map(({ initiator, says }): Row => ({
    before: () => screen.findByRole("heading", { level: 1, name: /iPhone 16/ }),
    cause: initiator,
    gone: "This device is gone.",
    mode: "worker",
    name: "device.deleted",
    page: "streaming page",
    path: "/fleet/wrk_a/devices/dev_1/",
    payload: { deviceId: "dev_1", initiator, physical: false },
    says,
    where: () => screen.getByRole("main"),
  })),
  {
    before: () => screen.findByRole("heading", { level: 1, name: "Fleet / mac-a" }),
    cause: "operator",
    gone: "This worker is not in the fleet.",
    mode: "gateway",
    name: "worker.removed",
    page: "worker page",
    path: "/fleet/wrk_a",
    payload: { label: "mac-a", reason: "operator", workerId: "wrk_a" },
    says: "An operator removed this worker.",
    where: () => screen.getByRole("main"),
  },
  {
    before: () => screen.findByRole("heading", { level: 1, name: "Fleet / mac-a" }),
    cause: "retention",
    gone: "This worker is not in the fleet.",
    mode: "gateway",
    name: "worker.removed",
    page: "worker page",
    path: "/fleet/wrk_a",
    payload: { label: "mac-a", reason: "retention", workerId: "wrk_a" },
    says: "The gateway forgot this worker after it was disconnected for too long.",
    where: () => screen.getByRole("main"),
  },
  {
    before: () => screen.findByRole("heading", { name: "iPhone 16 18.4" }),
    cause: "lease-end",
    gone: "This device is gone.",
    mode: "gateway",
    name: "device.deleted",
    page: "device drawer",
    path: "/fleet/wrk_a/dev_1",
    payload: { deviceId: "dev_1", initiator: "lease-end", physical: false, workerId: "wrk_a" },
    says: "The device was deleted when its lease ended.",
    where: () => screen.getByRole("dialog"),
  },
  {
    before: () => screen.findByRole("heading", { name: "iPhone 16 18.4" }),
    cause: "operator",
    gone: "This device is gone.",
    mode: "worker",
    name: "device.deleted",
    page: "device drawer",
    path: "/fleet/wrk_a/dev_1",
    payload: { deviceId: "dev_1", initiator: "operator", physical: false },
    says: "An operator deleted the device.",
    where: () => screen.getByRole("dialog"),
  },
  {
    before: () => screen.findByRole("heading", { level: 1, name: /iPhone 16/ }),
    cause: "operator",
    gone: "This device is gone.",
    mode: "worker",
    name: "device.deleted",
    page: "streaming page",
    path: "/fleet/wrk_a/devices/dev_1/",
    payload: { deviceId: "dev_1", initiator: "operator", physical: false },
    says: "An operator deleted the device.",
    where: () => screen.getByRole("main"),
  },
  {
    before: () => within(screen.getByRole("region", { name: "Lease" })).findByText("Lease id"),
    cause: "deadline",
    gone: "This lease is not held.",
    mode: "gateway",
    name: "lease.expired",
    page: "lease inspector",
    path: "/leases/wrk_a.lse_1/",
    payload: { deviceId: "dev_1", leaseId: "lse_1", ownerId: "tok_agent", workerId: "wrk_a" },
    says: "The lease expired.",
    where: () => screen.getByRole("region", { name: "Lease" }),
  },
  {
    before: () => within(screen.getByRole("region", { name: "Lease" })).findByText("Lease id"),
    cause: "idle",
    gone: "This lease is not held.",
    mode: "worker",
    name: "lease.released",
    page: "lease inspector",
    path: "/leases/lse_1/",
    payload: { deviceId: "dev_1", leaseId: "lse_1", ownerId: "tok_agent", reason: "idle" },
    says: IDLE,
    where: () => screen.getByRole("region", { name: "Lease" }),
  },
];

// why: the daemon's answers before and after the event: the worker, its device and the lease are
// listed, then the one the event ends is not.
function daemon(row: Row, listed: () => boolean): Routes {
  const leaseId = row.mode === "gateway" ? "wrk_a.lse_1" : "lse_1";
  const ended = (what: "worker" | "device" | "lease") =>
    !listed() &&
    (what === "worker"
      ? row.name === "worker.removed"
      : what === "device"
        ? row.name === "device.deleted"
        : row.name.startsWith("lease."));
  const leases = () => (ended("lease") ? [] : [lease({ id: leaseId, requesterId: "agent-1" })]);
  return {
    "/v1/leases": () => ({ body: { leases: leases() } }),
    "/v1/leases/*": () =>
      ended("lease")
        ? { body: { error: { code: "UNKNOWN_LEASE", message: "No such lease" } }, status: 404 }
        : { body: { lease: leaseDetails({ deviceId: "dev_1", id: leaseId, workerId: "wrk_a" }) } },
    "/v1/stream/workers/wrk_a/devices/dev_1": () => new Promise(() => undefined),
    "/v1/workers": () => ({
      body: {
        workers: ended("worker")
          ? []
          : [
              worker({
                capabilities: [{ name: "stream", state: "available" }] as never,
                devices: ended("device") ? [] : [device({ id: "dev_1" })],
                id: "wrk_a",
                label: "mac-a",
              }),
            ],
      },
    }),
  };
}

describe("a page open on a worker, device or lease that ends", () => {
  it.each(ROWS)(
    "the $page on a $mode says why ($name, $cause) beside its gone words",
    async (row) => {
      let listed = true;
      const { events } = renderConsole({
        mode: row.mode,
        path: row.path,
        routes: daemon(row, () => listed),
      });
      expect(await row.before()).toBeVisible();

      listed = false;
      events.push(row.name, event(row.name, row.payload));

      await waitFor(() =>
        expect(row.where()).toHaveTextContent(
          new RegExp(`${escapeRegExp(row.says)}\\s*${escapeRegExp(row.gone)}`),
        ),
      );
    },
  );
});
