import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { WorkerDevice } from "../model/workers";
import { type Answer, type Routes, renderConsole } from "../test/console";
import {
  attachedPhones,
  device,
  enrolledPhone,
  lease,
  NOW,
  request,
  worker,
  workerItem,
} from "../test/fixtures";

const PHONE = device({ id: "dev_1" });
const HOST = worker({ devices: [PHONE], id: "wrk_1", label: "mac-studio-01" });

function leaseDetail(id: string) {
  return {
    lease: {
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      device: "iPhone 16",
      deviceId: "dev_1",
      expiresAt: new Date(NOW + 600_000).toISOString(),
      id,
      udid: "UDID-1",
    },
  };
}

// why: the daemon holds its leases until a release arrives; the test answers the release the way
// the daemon does, then announces it on the event stream like the daemon.
function leaseRoutes(holders: readonly string[], onDelete?: () => Answer | Promise<Answer>) {
  const held = new Map(holders.map((holder, i) => [`lse_${String(i + 1)}`, holder]));
  const routes: Routes = {
    "/v1/leases": () => ({
      body: {
        leases: [...held].map(([id, requesterId]) => lease({ id, requesterId })),
      },
    }),
    "/v1/leases/*": (call) => {
      const id = call.path.split("/").at(-1) ?? "";
      return held.has(id)
        ? { body: leaseDetail(id) }
        : { body: { error: { code: "UNKNOWN_LEASE", message: "No such lease" } }, status: 404 };
    },
    "/v1/workers": { body: { workers: [HOST] } },
    "DELETE /v1/leases/*": async (call) => {
      const answer = (await onDelete?.()) ?? {};
      if ((answer.status ?? 200) < 400) held.delete(call.path.split("/").at(-1) ?? "");
      return { body: {}, ...answer };
    },
  };
  return { held, routes };
}

// why: an error toast is also an alertdialog, so a confirmation is told apart by its title.
function dialogNamed(name: string): HTMLElement | null {
  return screen.queryByRole("alertdialog", { name });
}

const WORKER_ACTION = /^(Drain|Undrain|Remove)/;

async function openLease(
  console: ReturnType<typeof renderConsole>,
  holder: string,
): Promise<HTMLElement> {
  await console.user.click(await screen.findByRole("link", { name: holder }));
  const pane = await screen.findByRole("region", { name: "Lease" });
  await within(pane).findByRole("button", { name: "Release" });
  return pane;
}

describe("the console acts", () => {
  it.each(["worker", "gateway"] as const)(
    "a lease is released from the lease inspector on a %s after a dialog, a toast follows, and the row has no menu",
    async (mode) => {
      const { held, routes } = leaseRoutes(["release-agent"]);
      const view = renderConsole({ mode, path: "/leases", routes });
      const pane = await openLease(view, "release-agent");
      expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
      await view.user.click(within(pane).getByRole("button", { name: "Release" }));
      const dialog = await screen.findByRole("alertdialog", {
        name: "Release release-agent's lease?",
      });
      expect(dialog).toHaveTextContent(
        "iPhone 16 on mac-studio-01 goes back to the pool now, and release-agent's next command on it fails.",
      );

      await view.user.click(within(dialog).getByRole("button", { name: "Keep" }));
      await waitFor(() => expect(dialogNamed("Release release-agent's lease?")).toBeNull());
      expect(view.callsTo("DELETE", "/v1/leases/lse_1")).toHaveLength(0);
      expect([...held.values()]).toEqual(["release-agent"]);

      await view.user.click(within(pane).getByRole("button", { name: "Release" }));
      await view.user.click(
        within(
          await screen.findByRole("alertdialog", { name: "Release release-agent's lease?" }),
        ).getByRole("button", { name: "Release lease" }),
      );
      expect(await screen.findByText("Released release-agent's lease")).toBeVisible();
      expect(screen.getByText("iPhone 16 on mac-studio-01 goes back to the pool.")).toBeVisible();
      expect(view.callsTo("DELETE", "/v1/leases/lse_1")).toHaveLength(1);
      expect(held.size).toBe(0);
      view.events.push("lease.released", {
        event: "lease.released",
        id: "evt_r",
        payload: { leaseId: "lse_1" },
        seq: 1,
        timestamp: NOW,
      });
      expect(await screen.findByText("This lease is not held.")).toBeVisible();
      expect(screen.queryByRole("link", { name: "release-agent" })).not.toBeInTheDocument();

      await view.user.click(screen.getByRole("button", { name: "View device" }));
      expect(window.location.pathname).toBe("/fleet/wrk_1/dev_1");
      expect(await screen.findByRole("dialog", { name: /iPhone 16/ })).toBeVisible();
    },
  );

  it("a waiting request is cancelled from the Queue's menu after a dialog, and leaves the list", async () => {
    let waiting = [request({ id: "req_1", requesterId: "waiter", spec: waiterSpec() })];
    const view = renderConsole({
      path: "/queue",
      routes: {
        "/v1/lease-requests": () => ({ body: { requests: waiting } }),
        "DELETE /v1/lease-requests/*": () => {
          waiting = [];
          return { body: {} };
        },
      },
    });
    const menu = await screen.findByRole("button", { name: "Actions for waiter" });

    await view.user.click(menu);
    await view.user.click(screen.getByRole("menuitem", { name: "Cancel request" }));
    const dialog = screen.getByRole("alertdialog", { name: "Cancel waiter's request?" });
    expect(dialog).toHaveTextContent(
      "waiter stops waiting for iOS iPhone 16, runtime 18.4 and gets an error.",
    );
    await view.user.click(within(dialog).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(dialogNamed("Cancel waiter's request?")).toBeNull());
    expect(view.callsTo("DELETE", "/v1/lease-requests/req_1")).toHaveLength(0);

    await view.user.click(menu);
    await view.user.click(screen.getByRole("menuitem", { name: "Cancel request" }));
    await view.user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Cancel waiter's request?" }),
      ).getByRole("button", { name: "Cancel request" }),
    );
    expect(await screen.findByText("Cancelled waiter's request")).toBeVisible();
    expect(view.callsTo("DELETE", "/v1/lease-requests/req_1")).toHaveLength(1);
    view.events.push("queue.changed", {
      event: "queue.changed",
      id: "evt_q",
      payload: {},
      seq: 1,
      timestamp: NOW,
    });
    expect(await screen.findByText("No requests are waiting.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Actions for waiter" })).not.toBeInTheDocument();
  });

  it("the Inbox's fix button undrains a drained worker, and the item leaves the Inbox", async () => {
    let drained = true;
    const view = renderConsole({
      path: "/inbox",
      routes: {
        "/v1/inbox": () => ({
          body: {
            items: drained
              ? [workerItem("drained", "Needs a look", worker({ drained, label: "inbox-a" }))]
              : [],
          },
        }),
        "DELETE /v1/workers/*/drain": () => {
          drained = false;
          return { body: {} };
        },
      },
    });
    const item = (await screen.findByText("inbox-a")).closest("li") as HTMLElement;

    await view.user.click(within(item).getByRole("button", { name: "Undrain" }));
    expect(await screen.findByText("inbox-a takes leases again")).toBeVisible();
    expect(view.callsTo("DELETE", "/v1/workers/wrk_1/drain")).toHaveLength(1);
    view.events.push("worker.updated", {
      event: "worker.updated",
      id: "evt_w",
      payload: {},
      seq: 1,
      timestamp: NOW,
    });
    expect(await screen.findByText("Nothing needs you.")).toBeVisible();
    expect(item).not.toBeInTheDocument();
  });

  it.each([
    ["the worker it names", "wrk_1", "inbox-a"],
    ["the gateway", null, "the gateway"],
  ])(
    "an update halted item on %s has a Resume that posts /v1/update/resume, and the item leaves the Inbox",
    async (_name, workerId, subject) => {
      let halted = true;
      const view = renderConsole({
        path: "/inbox",
        routes: {
          "/v1/inbox": () => ({
            body: {
              items: halted
                ? [
                    {
                      condition: "update halted",
                      group: "Needs a look",
                      halt: {
                        at: NOW - 1_000,
                        message: "it did not come back",
                        reason: "worker-failed",
                        to: "1.0.1",
                        workerId,
                        ...(workerId === null ? {} : { workerLabel: "inbox-a" }),
                      },
                      key: `${workerId ?? "gateway"}/update-halted`,
                    },
                  ]
                : [],
            },
          }),
          "POST /v1/update/resume": () => {
            halted = false;
            return { body: {} };
          },
        },
      });
      const item = (await screen.findByText(subject)).closest("li") as HTMLElement;
      expect(within(item).getByText("update halted")).toBeVisible();

      await view.user.click(within(item).getByRole("button", { name: "Resume" }));

      await waitFor(() => expect(view.callsTo("POST", "/v1/update/resume")).toHaveLength(1));
      view.events.push("worker.updated", {
        event: "worker.updated",
        id: "evt_w",
        payload: {},
        seq: 1,
        timestamp: NOW,
      });
      expect(await screen.findByText("Nothing needs you.")).toBeVisible();
      expect(item).not.toBeInTheDocument();
    },
  );

  it("a refused action shows an error toast with the daemon's message and Retry, which sends again, while the dialog stays open as the row leaves", async () => {
    const { held, routes } = leaseRoutes(["refused-agent"], () => ({
      body: { error: { code: "UNKNOWN_LEASE", message: "No lease lse_1 is held." } },
      status: 404,
    }));
    const view = renderConsole({ path: "/leases", routes });
    const pane = await openLease(view, "refused-agent");
    await view.user.click(within(pane).getByRole("button", { name: "Release" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Release refused-agent's lease?",
    });

    held.clear();
    view.events.push("lease.released", {
      event: "lease.released",
      id: "evt_r",
      payload: { leaseId: "lse_1" },
      seq: 1,
      timestamp: NOW,
    });
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "refused-agent" })).not.toBeInTheDocument(),
    );
    expect(dialog).toBeVisible();

    await view.user.click(within(dialog).getByRole("button", { name: "Release lease" }));
    const toasts = within(await screen.findByRole("region", { name: "Notifications" }));
    expect(await toasts.findByText("Couldn't release refused-agent's lease")).toBeVisible();
    expect(toasts.getByText("No lease lse_1 is held.")).toBeVisible();
    await waitFor(() => expect(dialogNamed("Release refused-agent's lease?")).toBeNull());
    expect(view.callsTo("DELETE", "/v1/leases/lse_1")).toHaveLength(1);

    await view.user.click(toasts.getByText("Retry", { exact: true }));
    await waitFor(() => expect(view.callsTo("DELETE", "/v1/leases/lse_1")).toHaveLength(2));
    expect(await toasts.findByText("Couldn't release refused-agent's lease")).toBeVisible();
  });

  it("a write that gets no answer shows The daemon did not answer. and the operator stays signed in", async () => {
    const { routes } = leaseRoutes(["silent-agent"]);
    const view = renderConsole({
      path: "/leases",
      routes: {
        ...routes,
        "DELETE /v1/leases/*": () => {
          throw new TypeError("Failed to fetch");
        },
      },
    });
    const pane = await openLease(view, "silent-agent");
    await view.user.click(within(pane).getByRole("button", { name: "Release" }));
    await view.user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Release silent-agent's lease?" }),
      ).getByRole("button", { name: "Release lease" }),
    );

    const toasts = within(await screen.findByRole("region", { name: "Notifications" }));
    expect(await toasts.findByText("Couldn't release silent-agent's lease")).toBeVisible();
    expect(toasts.getByText("The daemon did not answer.")).toBeVisible();
    expect(screen.getByRole("heading", { level: 1, name: "Leases" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "silent-agent" })).toBeVisible();
  });

  it("drops an operator's Retry on switching to a viewer, even if it is clicked during the switch", async () => {
    const { routes } = leaseRoutes(["refused-agent"], () => ({
      body: { error: { code: "UNKNOWN_LEASE", message: "No lease lse_1 is held." } },
      status: 404,
    }));
    const view = renderConsole({
      path: "/leases",
      routes: {
        ...routes,
        "/v1/identity": ({ bearer }) => ({
          body: { name: bearer, role: bearer === "tok_viewer" ? "viewer" : "admin" },
        }),
      },
    });
    const pane = await openLease(view, "refused-agent");
    await view.user.click(within(pane).getByRole("button", { name: "Release" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Release refused-agent's lease?",
    });
    await view.user.click(within(dialog).getByRole("button", { name: "Release lease" }));
    const retry = await within(
      await screen.findByRole("region", { name: "Notifications" }),
    ).findByRole("button", { name: "Retry" });
    act(() => {
      view.session.signIn("tok_viewer");
      fireEvent.click(retry);
    });

    expect(await screen.findByText("Read-only")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(view.callsTo("DELETE", "/v1/leases/lse_1").map((call) => call.bearer)).toEqual([
      "tok_operator",
    ]);
  });

  it("restores operator controls when the first identity read fails and the connection recovers", async () => {
    const { routes } = leaseRoutes(["agent-a"]);
    let identityReads = 0;
    const view = renderConsole({
      path: "/leases",
      routes: {
        ...routes,
        "/v1/healthz": { body: { ok: true } },
        "/v1/identity": () => {
          identityReads += 1;
          if (identityReads === 1) throw new TypeError("Failed to fetch");
          return { body: { name: "operator", role: "admin" } };
        },
      },
    });

    const pane = await openLease(view, "agent-a");
    expect(within(pane).getByRole("button", { name: "Release" })).toBeVisible();
    expect(view.callsTo("GET", "/v1/identity")).toHaveLength(2);
  });

  it("retries an identity refusal that arrives after the stream has already recovered", async () => {
    const { routes } = leaseRoutes(["agent-a"]);
    let answerIdentity!: (answer: Answer) => void;
    const firstIdentity = new Promise<Answer>((resolve) => {
      answerIdentity = resolve;
    });
    let identityReads = 0;
    const view = renderConsole({
      path: "/leases",
      routes: {
        ...routes,
        "/v1/healthz": { body: { ok: true } },
        "/v1/identity": () => {
          identityReads += 1;
          if (identityReads === 1) return firstIdentity;
          return { body: { name: "operator", role: "admin" } };
        },
      },
    });

    expect(await screen.findByRole("link", { name: "agent-a" })).toBeVisible();
    view.events.drop();
    expect(await screen.findByText("Reconnecting")).toBeVisible();
    expect(await screen.findByText("Connected", {}, { timeout: 2_000 })).toBeVisible();
    expect(view.callsTo("GET", "/v1/identity")).toHaveLength(1);

    await act(async () => {
      answerIdentity({
        body: { error: { code: "UNAVAILABLE", message: "Try again." } },
        status: 503,
      });
    });
    const pane = await openLease(view, "agent-a");
    expect(within(pane).getByRole("button", { name: "Release" })).toBeVisible();
    expect(view.callsTo("GET", "/v1/identity")).toHaveLength(2);
  });

  it("restores operator controls after identity temporarily refuses while the stream stays open", async () => {
    const { routes } = leaseRoutes(["agent-a"]);
    let refused = 0;
    const view = renderConsole({
      path: "/leases",
      routes: {
        ...routes,
        "/v1/identity": () => {
          if (refused < 4) {
            refused += 1;
            return {
              body: { error: { code: "UNAVAILABLE", message: "Try again." } },
              status: 503,
            };
          }
          return { body: { name: "operator", role: "admin" } };
        },
      },
    });

    await view.user.click(await screen.findByRole("link", { name: "agent-a" }));
    const pane = within(await screen.findByRole("region", { name: "Lease" }));
    expect(await pane.findByRole("button", { name: "Release" }, { timeout: 4_000 })).toBeVisible();
    expect(view.callsTo("GET", "/v1/healthz")).toHaveLength(0);
  });

  it("a write the daemon answers with 401 shows no error toast and signs the operator out", async () => {
    const { routes } = leaseRoutes(["expired-agent"], () => ({
      body: { error: { code: "UNAUTHENTICATED", message: "Unknown bearer token" } },
      status: 401,
    }));
    const view = renderConsole({ path: "/leases", routes });
    const pane = await openLease(view, "expired-agent");
    await view.user.click(within(pane).getByRole("button", { name: "Release" }));
    await view.user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Release expired-agent's lease?" }),
      ).getByRole("button", { name: "Release lease" }),
    );

    expect(await screen.findByRole("button", { name: "Sign in" })).toBeVisible();
    expect(screen.queryByText("Couldn't release expired-agent's lease")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("while a release is in flight its button reads Releasing… and is disabled, and a second click sends no second DELETE", async () => {
    let answer: () => void = () => undefined;
    const { routes } = leaseRoutes(
      ["slow-agent"],
      () =>
        new Promise((resolve) => {
          answer = () => resolve({});
        }),
    );
    const view = renderConsole({ path: "/leases", routes });
    const pane = await openLease(view, "slow-agent");
    await view.user.click(within(pane).getByRole("button", { name: "Release" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Release slow-agent's lease?" });
    await view.user.click(within(dialog).getByRole("button", { name: "Release lease" }));

    const busy = await within(dialog).findByRole("button", { name: "Releasing…" });
    expect(busy).toBeDisabled();
    await view.user.click(busy);
    await view.user.keyboard("{Escape}");
    expect(dialog).toBeVisible();
    expect(view.callsTo("DELETE", "/v1/leases/lse_1")).toHaveLength(1);

    answer();
    await waitFor(() => expect(dialogNamed("Release slow-agent's lease?")).toBeNull());
    expect(await screen.findByText("Released slow-agent's lease")).toBeVisible();
    expect(view.callsTo("DELETE", "/v1/leases/lse_1")).toHaveLength(1);
  });

  it("on a single host the lease inspector and Inbox offer no worker actions", async () => {
    const { routes } = leaseRoutes(["solo-agent"]);
    const drained = workerItem(
      "drained",
      "Needs a look",
      worker({ drained: true, id: "wrk_solo" }),
    );
    const view = renderConsole({
      mode: "worker",
      path: "/leases",
      routes: { ...routes, "/v1/inbox": { body: { items: [drained] } } },
    });
    const pane = await openLease(view, "solo-agent");
    expect(within(pane).getByRole("button", { name: "Release" })).toBeVisible();
    expect(within(pane).queryByRole("button", { name: WORKER_ACTION })).not.toBeInTheDocument();

    await view.user.click(screen.getByRole("link", { name: /^Inbox/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeVisible();
    expect(await screen.findByRole("link", { name: /mac-studio-01/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: WORKER_ACTION })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
  });

  it("a read-only viewer sees Read-only in the sidebar and no mutating actions on Leases, Queue, Fleet, Inbox or Search", async () => {
    const { routes } = leaseRoutes(["agent-a"]);
    const waiting = request({ id: "req_1", requesterId: "agent-b", spec: waiterSpec() });
    const drained = workerItem(
      "drained",
      "Needs a look",
      worker({ drained: true, id: "wrk_1", label: "mac-studio-01" }),
    );
    const view = renderConsole({
      mode: "gateway",
      path: "/leases",
      role: "viewer",
      routes: {
        ...routes,
        "/v1/inbox": { body: { items: [drained] } },
        "/v1/lease-requests": { body: { requests: [waiting] } },
        "/v1/workers": {
          body: { workers: [worker({ drained: true, id: "wrk_1", label: "mac-studio-01" })] },
        },
      },
    });
    expect(await screen.findByText("Read-only")).toBeVisible();

    await view.user.click(await screen.findByRole("link", { name: "agent-a" }));
    const pane = await screen.findByRole("region", { name: "Lease" });
    expect(await within(pane).findByRole("button", { name: "Copy id" })).toBeVisible();
    expect(within(pane).queryByRole("button", { name: "Release" })).not.toBeInTheDocument();

    await view.user.click(screen.getByRole("link", { name: /^Queue/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Queue" })).toBeVisible();
    expect(await screen.findByText("agent-b")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();

    await view.user.click(screen.getByRole("link", { name: /^Fleet/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
    expect(await screen.findByRole("link", { name: /mac-studio-01/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: WORKER_ACTION })).not.toBeInTheDocument();

    await view.user.click(screen.getByRole("link", { name: /^Inbox/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeVisible();
    expect(screen.queryByRole("button", { name: WORKER_ACTION })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();

    await view.user.keyboard("{Control>}k{/Control}");
    const search = await screen.findByRole("combobox");
    await view.user.type(search, "undrain");
    expect(screen.queryByText(/Undrain —/)).not.toBeInTheDocument();
  });
});

async function openEnrol(
  attached: Routes[string],
  post: Routes[string] = { body: enrolledPhone() },
) {
  const view = renderConsole({
    mode: "worker",
    path: "/fleet/wrk_1",
    routes: {
      "/v1/attached-phones": attached,
      "/v1/workers": { body: { workers: [HOST] } },
      "POST /v1/devices": post,
    },
  });
  await view.user.click(await screen.findByRole("button", { name: "Enrol phone…" }));
  return { dialog: await screen.findByRole("dialog", { name: "Enrol a phone" }), view };
}

describe("Enrol phone…", () => {
  it("sends one POST /v1/devices for a listed or typed phone and toasts enrolled or enrolled again, and a refusal shows the daemon's message with a Retry that sends the same body", async () => {
    const view = renderConsole({
      mode: "worker",
      path: "/fleet/wrk_1",
      routes: {
        "/v1/attached-phones": {
          body: attachedPhones({ phones: [{ id: "00008110-001A2B3C4D5E", platform: "ios" }] }),
        },
        "/v1/workers": { body: { workers: [HOST] } },
        "POST /v1/devices": { body: enrolledPhone() },
      },
    });

    await view.user.click(await screen.findByRole("button", { name: "Enrol phone…" }));
    const dialog = await screen.findByRole("dialog", { name: "Enrol a phone" });
    expect(
      await within(dialog).findByRole("radio", { name: /00008110-001A2B3C4D5E/ }),
    ).toBeChecked();
    expect(view.callsTo("POST", "/v1/devices")).toHaveLength(0);
    await view.user.click(within(dialog).getByRole("button", { name: "Enrol" }));

    expect(await screen.findByText("Enrolled iPhone 15 (iOS 18.5)")).toBeVisible();
    expect(screen.getByText("3 user apps recorded.")).toBeVisible();
    expect(view.callsTo("POST", "/v1/devices").map((call) => call.body)).toEqual([
      { id: "00008110-001A2B3C4D5E", platform: "ios" },
    ]);
    view.unmount();

    const typed = await openEnrol(
      { body: attachedPhones() },
      {
        body: enrolledPhone({
          platform: "android",
          reenrolled: true,
          appCount: 1,
          osVersion: "15",
        }),
      },
    );
    await typed.view.user.click(within(typed.dialog).getByRole("radio", { name: "Android" }));
    await typed.view.user.type(
      within(typed.dialog).getByRole("textbox", { name: "Phone id" }),
      "192.168.1.5:5555",
    );
    await typed.view.user.click(within(typed.dialog).getByRole("button", { name: "Enrol" }));
    expect(await screen.findByText("Enrolled iPhone 15 (Android 15) again")).toBeVisible();
    expect(screen.getByText("1 user app recorded.")).toBeVisible();
    expect(typed.view.callsTo("POST", "/v1/devices").map((call) => call.body)).toEqual([
      { id: "192.168.1.5:5555", platform: "android" },
    ]);
    typed.view.unmount();

    for (const [status, code, message] of [
      [422, "DEVICE_NOT_ENROLLABLE", "this phone is locked: unlock it and try again"],
      [400, "BAD_REQUEST", "id: must not contain whitespace or control characters"],
    ] as const) {
      const refused = await openEnrol(
        { body: attachedPhones() },
        { body: { error: { code, message } }, status },
      );
      await refused.view.user.type(
        within(refused.dialog).getByRole("textbox", { name: "Phone id" }),
        "R5CT 1234",
      );
      await refused.view.user.click(within(refused.dialog).getByRole("button", { name: "Enrol" }));
      const toasts = within(await screen.findByRole("region", { name: "Notifications" }));
      expect(await toasts.findByText("Couldn't enrol R5CT 1234")).toBeVisible();
      expect(toasts.getByText(message)).toBeVisible();
      await refused.view.user.click(toasts.getByText("Retry", { exact: true }));
      await waitFor(() => expect(refused.view.callsTo("POST", "/v1/devices")).toHaveLength(2));
      expect(refused.view.callsTo("POST", "/v1/devices").map((call) => call.body)).toEqual([
        { id: "R5CT 1234", platform: "ios" },
        { id: "R5CT 1234", platform: "ios" },
      ]);
      refused.view.unmount();
    }
  });
});

describe("while an Enrol is out", () => {
  const LISTED_ONE = attachedPhones({ phones: [{ id: "00008110-001A2B3C4D5E", platform: "ios" }] });

  it("the dialog stays open with a disabled Enrolling… until the write settles", async () => {
    let answer: () => void = () => undefined;
    const enrol = await openEnrol(
      { body: LISTED_ONE },
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ body: enrolledPhone() });
        }),
    );
    await within(enrol.dialog).findByRole("radio", { name: /00008110-001A2B3C4D5E/ });
    await enrol.view.user.click(within(enrol.dialog).getByRole("button", { name: "Enrol" }));

    const busy = await within(enrol.dialog).findByRole("button", { name: "Enrolling…" });
    expect(busy).toBeDisabled();
    await enrol.view.user.keyboard("{Escape}");
    expect(enrol.dialog).toBeVisible();
    expect(enrol.view.callsTo("POST", "/v1/devices")).toHaveLength(1);

    answer();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Enrol a phone" })).not.toBeInTheDocument(),
    );
    expect(await screen.findByText("Enrolled iPhone 15 (iOS 18.5)")).toBeVisible();
  });

  it("a Retry left from a refusal sends nothing over an open dialog, whose own Enrol still sends", async () => {
    let refuse = true;
    const enrol = await openEnrol({ body: attachedPhones() }, () =>
      refuse
        ? { body: { error: { code: "DEVICE_NOT_ENROLLABLE", message: "locked" } }, status: 422 }
        : { body: enrolledPhone() },
    );
    await enrol.view.user.type(
      within(enrol.dialog).getByRole("textbox", { name: "Phone id" }),
      "first",
    );
    await enrol.view.user.click(within(enrol.dialog).getByRole("button", { name: "Enrol" }));
    const toasts = within(await screen.findByRole("region", { name: "Notifications" }));
    const retry = await toasts.findByText("Retry", { exact: true });

    refuse = false;
    await enrol.view.user.click(await screen.findByRole("button", { name: "Enrol phone…" }));
    const second = await screen.findByRole("dialog", { name: "Enrol a phone" });
    await enrol.view.user.type(within(second).getByRole("textbox", { name: "Phone id" }), "second");
    fireEvent.click(retry);
    expect(enrol.view.callsTo("POST", "/v1/devices")).toHaveLength(1);

    await enrol.view.user.click(within(second).getByRole("button", { name: "Enrol" }));
    expect(await screen.findByText("Enrolled iPhone 15 (iOS 18.5)")).toBeVisible();
    expect(enrol.view.callsTo("POST", "/v1/devices").map((call) => call.body)).toEqual([
      { id: "first", platform: "ios" },
      { id: "second", platform: "ios" },
    ]);
  });
});

describe("an Enrol dialog open when the session ends", () => {
  it("is gone after the next sign-in, and a new Enrol phone… opens one dialog that Cancel closes", async () => {
    const enrol = await openEnrol({ body: attachedPhones() });

    act(() => enrol.view.session.signOut());
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeVisible();
    act(() => enrol.view.session.signIn("tok_operator"));

    expect(await screen.findByRole("button", { name: "Enrol phone…" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Enrol a phone" })).not.toBeInTheDocument();
    await enrol.view.user.click(screen.getByRole("button", { name: "Enrol phone…" }));
    const dialog = await screen.findByRole("dialog", { name: "Enrol a phone" });
    await enrol.view.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("a poll of the Enrol dialog's list", () => {
  // why: testing-library advances a fake clock through `jest`, which vitest does not define; this
  // is vitest's clock under that name, set for these tests alone.
  beforeAll(() => {
    Object.assign(globalThis, { jest: { advanceTimersByTime: vi.advanceTimersByTime.bind(vi) } });
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, "jest");
  });

  it.each([
    ["picked", /R5CT1234ABC/, "R5CT1234ABC", "Android R5CT1234ABC"],
    ["defaulted", undefined, "00008110-001A2B3C4D5E", "iOS 00008110-001A2B3C4D5E"],
  ])(
    "leaves nothing chosen, and Enrol disabled, when the %s phone has left the list",
    async (_how, pick, gone, label) => {
      let plugged: readonly { id: string; platform: "ios" | "android" }[] = [
        { id: "00008110-001A2B3C4D5E", platform: "ios" },
        { id: "R5CT1234ABC", platform: "android" },
      ];
      const view = renderConsole({
        fakeTimers: true,
        mode: "worker",
        path: "/fleet/wrk_1",
        routes: {
          "/v1/attached-phones": () => ({ body: attachedPhones({ phones: [...plugged] }) }),
          "/v1/workers": { body: { workers: [HOST] } },
        },
      });
      await view.user.click(await screen.findByRole("button", { name: "Enrol phone…" }));
      const dialog = await screen.findByRole("dialog", { name: "Enrol a phone" });
      if (pick !== undefined) {
        await view.user.click(await within(dialog).findByRole("radio", { name: pick }));
      }
      plugged = plugged.filter((phone) => phone.id !== gone);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(within(dialog).queryByText(label)).toBeNull());
      for (const radio of within(dialog).getAllByRole("radio")) expect(radio).not.toBeChecked();
      expect(within(dialog).getByRole("button", { name: "Enrol" })).toBeDisabled();
    },
  );
});

describe("opening Enrol phone…", () => {
  it("from the worker page, the Fleet row and ⌘K opens the Enrol dialog and sends nothing, and Cancel closes it", async () => {
    const routes: Routes = {
      "/v1/attached-phones": { body: attachedPhones() },
      "/v1/workers": { body: { workers: [HOST] } },
    };
    const view = renderConsole({ mode: "worker", path: "/fleet", routes });
    const opened = async () => {
      const dialog = await screen.findByRole("dialog", { name: "Enrol a phone" });
      await view.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    };

    await view.user.click(await screen.findByRole("button", { name: "Actions for mac-studio-01" }));
    await view.user.click(screen.getByRole("menuitem", { name: "Enrol phone…" }));
    await opened();

    await view.user.click(screen.getByRole("link", { name: "mac-studio-01" }));
    await view.user.click(await screen.findByRole("button", { name: "Enrol phone…" }));
    await opened();

    await view.user.keyboard("{Control>}k{/Control}");
    await view.user.keyboard("enrol");
    await view.user.click(await screen.findByRole("option", { name: /Enrol phone…/ }));
    await opened();

    expect(view.calls.filter((call) => call.method !== "GET")).toEqual([]);
  });
});

describe("the Enrol dialog's list", () => {
  const LISTED = [
    { id: "00008110-001A2B3C4D5E", platform: "ios" },
    { id: "R5CT1234ABC", platform: "android" },
  ] as const;

  it("lists the phones with the first chosen, or the empty line, an unreadable platform, a refused read or the loading line, always with Another id, whose empty id keeps Enrol disabled", async () => {
    const phones = await openEnrol({ body: attachedPhones({ phones: [...LISTED] }) });
    const [first, second, other] = await within(phones.dialog).findAllByRole("radio");
    expect(phones.dialog).toHaveTextContent("iOS 00008110-001A2B3C4D5E");
    expect(phones.dialog).toHaveTextContent("Android R5CT1234ABC");
    expect([first, second, other].map((radio) => (radio as HTMLInputElement).checked)).toEqual([
      true,
      false,
      false,
    ]);
    expect(within(phones.dialog).getByRole("button", { name: "Enrol" })).toBeEnabled();
    phones.view.unmount();

    const none = await openEnrol({ body: attachedPhones() });
    expect(
      await within(none.dialog).findByText("No phone without a record is plugged in."),
    ).toBeVisible();
    expect(within(none.dialog).getByRole("radio", { name: "Another id" })).toBeChecked();
    expect(none.dialog).toHaveTextContent(
      "The UDID from xcrun devicectl list devices, the serial from adb devices -l, or a network phone's address.",
    );
    const enrol = within(none.dialog).getByRole("button", { name: "Enrol" });
    expect(enrol).toBeDisabled();
    await none.view.user.click(within(none.dialog).getByRole("radio", { name: "Android" }));
    await none.view.user.type(within(none.dialog).getByRole("textbox", { name: "Phone id" }), "x");
    expect(enrol).toBeEnabled();
    none.view.unmount();

    const unreadable = await openEnrol({
      body: attachedPhones({
        phones: [LISTED[0]],
        unreadable: [
          { message: "could not read the device list (adb devices -l)", platform: "android" },
        ],
      }),
    });
    expect(
      await within(unreadable.dialog).findByText(
        "Android phones could not be listed: could not read the device list (adb devices -l)",
      ),
    ).toBeVisible();
    expect(unreadable.dialog).toHaveTextContent("iOS 00008110-001A2B3C4D5E");
    unreadable.view.unmount();

    const unreadableOnly = await openEnrol({
      body: attachedPhones({
        unreadable: [
          { message: "could not read the device list (adb devices -l)", platform: "android" },
        ],
      }),
    });
    expect(
      await within(unreadableOnly.dialog).findByText(
        "Android phones could not be listed: could not read the device list (adb devices -l)",
      ),
    ).toBeVisible();
    expect(
      within(unreadableOnly.dialog).getByText("No phone without a record is plugged in."),
    ).toBeVisible();
    unreadableOnly.view.unmount();

    const refused = await openEnrol({ status: 404 });
    expect(await within(refused.dialog).findByText("The daemon answered 404")).toBeVisible();
    expect(
      within(refused.dialog).queryByText("No phone without a record is plugged in."),
    ).not.toBeInTheDocument();
    expect(within(refused.dialog).getByRole("radio", { name: "Another id" })).toBeChecked();
    await refused.view.user.type(
      within(refused.dialog).getByRole("textbox", { name: "Phone id" }),
      "00008110-001A",
    );
    await refused.view.user.click(within(refused.dialog).getByRole("button", { name: "Enrol" }));
    await waitFor(() => expect(refused.view.callsTo("POST", "/v1/devices")).toHaveLength(1));
    refused.view.unmount();

    let listed: () => void = () => undefined;
    const loading = await openEnrol(
      () =>
        new Promise((resolve) => {
          listed = () => resolve({ body: attachedPhones({ phones: [LISTED[0]] }) });
        }),
    );
    expect(within(loading.dialog).getByText("Looking for phones…")).toBeVisible();
    expect(within(loading.dialog).getByRole("radio", { name: "Another id" })).toBeChecked();
    expect(loading.view.callsTo("POST", "/v1/devices")).toHaveLength(0);
    // why: the list that arrives while an id is typed lists the phone and keeps the typed id.
    const field = within(loading.dialog).getByRole("textbox", { name: "Phone id" });
    await loading.view.user.type(field, "192.168.1.5:5555");
    listed();
    expect(await within(loading.dialog).findByText("iOS 00008110-001A2B3C4D5E")).toBeVisible();
    expect(within(loading.dialog).getByRole("radio", { name: "Another id" })).toBeChecked();
    expect(within(loading.dialog).getByRole("textbox", { name: "Phone id" })).toHaveValue(
      "192.168.1.5:5555",
    );
  });
});

describe("Remove phone", () => {
  const ENROLLED = device({
    driverDeviceId: "00008110-001A",
    id: "dev_phone",
    physical: true,
    spec: { model: "iPhone 15", osVersion: "18.5", physical: true, platform: "ios" },
  } as Partial<WorkerDevice>);

  it("is offered on an idle phone's row and drawer, removes it after a confirm, and its row leaves the Devices tab once the event arrives", async () => {
    let phones = [ENROLLED];
    const view = renderConsole({
      mode: "worker",
      path: "/fleet/wrk_1/dev_phone?tab=devices",
      routes: {
        "/v1/workers": () => ({ body: { workers: [{ ...HOST, devices: phones }] } }),
        "DELETE /v1/devices/*": () => {
          phones = [];
          return { body: { driverDeviceId: "00008110-001A", id: "dev_phone" } };
        },
      },
    });
    const drawer = await screen.findByRole("dialog", { name: /iPhone 15/ });
    await view.user.click(within(drawer).getByRole("button", { name: "Actions for iPhone 15" }));
    await view.user.click(screen.getByRole("menuitem", { name: "Remove phone" }));
    const keep = await screen.findByRole("alertdialog", {
      name: "Remove iPhone 15 (00008110-001A)?",
    });
    await view.user.click(within(keep).getByRole("button", { name: "Keep" }));
    expect(view.callsTo("DELETE", "/v1/devices/00008110-001A")).toHaveLength(0);

    await view.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await view.user.click(await screen.findByRole("button", { name: "Actions for iPhone 15" }));
    await view.user.click(screen.getByRole("menuitem", { name: "Remove phone" }));
    await view.user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Remove iPhone 15 (00008110-001A)?" }),
      ).getByRole("button", { name: "Remove phone" }),
    );

    expect(await screen.findByText("Removed iPhone 15")).toBeVisible();
    expect(view.callsTo("DELETE", "/v1/devices/00008110-001A")).toHaveLength(1);
    view.events.push("device.deleted", {
      event: "device.deleted",
      id: "evt_d",
      payload: { deviceId: "dev_phone" },
      seq: 1,
      timestamp: NOW,
    });
    expect(await screen.findByText("No devices.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Actions for iPhone 15" })).not.toBeInTheDocument();
  });

  it("a Retry left from another item's refusal still sends over an open Enrol dialog", async () => {
    const view = renderConsole({
      mode: "worker",
      path: "/fleet/wrk_1?tab=devices",
      routes: {
        "/v1/attached-phones": { body: attachedPhones() },
        "/v1/workers": { body: { workers: [{ ...HOST, devices: [ENROLLED] }] } },
        "DELETE /v1/devices/*": () => ({
          body: { error: { code: "DEVICE_IN_USE", message: "in use" } },
          status: 409,
        }),
      },
    });
    await view.user.click(await screen.findByRole("button", { name: "Actions for iPhone 15" }));
    await view.user.click(screen.getByRole("menuitem", { name: "Remove phone" }));
    await view.user.click(
      within(
        await screen.findByRole("alertdialog", { name: "Remove iPhone 15 (00008110-001A)?" }),
      ).getByRole("button", { name: "Remove phone" }),
    );
    const retry = await within(
      await screen.findByRole("region", { name: "Notifications" }),
    ).findByText("Retry", { exact: true });
    await view.user.click(await screen.findByRole("button", { name: "Enrol phone…" }));
    await screen.findByRole("dialog", { name: "Enrol a phone" });

    fireEvent.click(retry);
    await waitFor(() =>
      expect(view.callsTo("DELETE", "/v1/devices/00008110-001A")).toHaveLength(2),
    );
  });
});

function waiterSpec() {
  return { model: "iPhone 16", osVersion: "18.4", platform: "ios" } as const;
}
