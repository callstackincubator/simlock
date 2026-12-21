import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  encodeScreenFrame,
  encodeScreenMeta,
  SCREEN_FRAME_TAG,
} from "../../../../src/driver-api/io/screen/index";
import { renderConsole } from "../../test/console";
import { device, event, lease, worker } from "../../test/fixtures";

const CAPABLE = [{ name: "stream", state: "available" }] as never;
const WATCHING = `/screens?watch=${encodeURIComponent(JSON.stringify(["wrk_1", "dev_1"]))}`;

function host(devices: readonly ReturnType<typeof device>[], leased: boolean) {
  return worker({
    capabilities: CAPABLE,
    devices: [...devices],
    leases: leased ? [lease()] : [],
  });
}

// why: the watched tile is named after its holder while leased and after its model once not, so it
// is found by the device id its name ends with.
function tile() {
  return screen.queryByRole("article", { name: /\(dev_1\)$/ });
}

describe("the Screens page", () => {
  it.each([
    {
      after: "reclaiming",
      event: "lease.expired",
      reason: "expired",
      shown: "The lease expired.",
    },
    {
      after: "absent",
      event: "lease.released",
      reason: "device-lost",
      shown: "The device was lost.",
    },
  ])(
    "keeps a watched device's tile with the reason its lease ended ($reason) while the device is $after, and after the worker stops listing it",
    async ({ after, event: name, reason, shown }) => {
      const other = device({ id: "dev_2", state: "ready" });
      let view = host([device({ state: "leased" }), other], true);
      // why: what a worker writes when a lease end stops a capture: meta first, then the last frame
      // that names the reason.
      const ended = new Uint8Array([
        ...encodeScreenMeta({ codec: "h264", fps: 30, height: 4, width: 4 }),
        ...encodeScreenFrame(
          SCREEN_FRAME_TAG.ended,
          new TextEncoder().encode(JSON.stringify({ reason })),
        ),
      ]);
      const { events, user } = renderConsole({
        mode: "worker",
        path: WATCHING,
        routes: {
          "GET /v1/stream/workers/wrk_1/devices/dev_1": { body: ended },
          "/v1/workers": () => ({ body: { workers: [view] } }),
        },
      });
      await user.click(await screen.findByRole("radio", { name: "All" }));
      // why: the running devices' table is the page's only one, and it names no label of its own.
      const listed = (id: string) => {
        const table = screen.queryByRole("table");
        return (
          table !== null &&
          within(table).queryByRole("button", { name: new RegExp(`\\(${id}\\)$`) }) !== null
        );
      };
      await waitFor(() => expect(listed("dev_1")).toBe(true));
      const said = () =>
        within(tile()!).queryByText((text) => text.startsWith(shown), { selector: "p" });
      await waitFor(() => expect(said()).not.toBeNull());

      view = host([device({ state: after as never }), other], false);
      events.push(name, event(name, { deviceId: "dev_1", leaseId: "lse_1" }));
      await waitFor(() => expect(listed("dev_1")).toBe(false));
      expect(listed("dev_2")).toBe(true);
      expect(tile()).not.toBeNull();
      expect(said()).not.toBeNull();

      view = host([], false);
      events.push("device.deleted", event("device.deleted", { deviceId: "dev_1" }));
      expect(await screen.findByText("No running devices.")).toBeVisible();
      expect(tile()).not.toBeNull();
      expect(said()).not.toBeNull();

      // why: a hidden tab swaps the picture for a notice and drops what the picture held, so the
      // reason has to be kept above it to be there when the tab is shown again.
      const visibility = (state: "hidden" | "visible") => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => state,
        });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
      };
      visibility("hidden");
      try {
        await waitFor(() => expect(said()).toBeNull());
      } finally {
        visibility("visible");
      }
      await waitFor(() => expect(said()).not.toBeNull());
    },
  );

  it("shows why a watched lease ended once its worker disconnected and then the device was removed, with capture off", async () => {
    let view = host([device({ state: "leased" })], true);
    const ended = new Uint8Array([
      ...encodeScreenMeta({ codec: "h264", fps: 30, height: 4, width: 4 }),
      ...encodeScreenFrame(
        SCREEN_FRAME_TAG.ended,
        new TextEncoder().encode(JSON.stringify({ reason: "expired" })),
      ),
    ]);
    let captures = 0;
    const { events } = renderConsole({
      mode: "worker",
      path: WATCHING,
      routes: {
        "GET /v1/stream/workers/wrk_1/devices/dev_1": () => {
          captures += 1;
          return { body: ended };
        },
        "/v1/workers": () => ({ body: { workers: [view] } }),
      },
    });
    const said = (text: string) =>
      within(tile()!).queryByText((found) => found.startsWith(text), { selector: "p" });
    await waitFor(() => expect(said("The lease expired.")).not.toBeNull());

    // why: the worker drops off first, so the tile's last offer says it cannot stream.
    view = { ...host([device({ state: "reclaiming" })], false), connection: "disconnected" };
    events.push("lease.expired", event("lease.expired", { deviceId: "dev_1", leaseId: "lse_1" }));
    expect(await within(tile()!).findByText(/is disconnected/)).toBeVisible();

    view = { ...host([], false), connection: "disconnected" };
    events.push("device.deleted", event("device.deleted", { deviceId: "dev_1" }));
    await waitFor(() => expect(said("The lease expired.")).not.toBeNull());
    expect(within(tile()!).queryByText(/is disconnected/)).toBeNull();
    expect(captures).toBe(1);
  });
});
