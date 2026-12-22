import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type Routes, renderConsole } from "../test/console";
import { worker } from "../test/fixtures";

const NAMES = ["toast-a", "toast-b", "toast-c", "toast-d"];

function fleet(drain: Routes[string]) {
  return renderConsole({
    path: "/fleet",
    routes: {
      "POST /v1/workers/*/drain": drain,
      "/v1/workers": {
        body: {
          workers: NAMES.map((label) => worker({ id: `wrk_${label}`, label })),
        },
      },
    },
  });
}

async function drain(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  await user.click(await screen.findByRole("menuitem", { name: "Drain" }));
  await user.pointer({ target: document.body });
  // why: the menu closes after its own short motion, and the next one cannot open before.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(500);
}

// why: a toast is a dialog, an alert dialog when it is an error.

// why: a toast's timer is Base UI's, so the clock moves under it from here on; the page is loaded first, because its reads are answered in real time.

describe("toasts", () => {
  // why: Testing Library waits on the real clock unless it sees Jest's name for the fake one; this
  // is vitest's clock under that name, set for these tests alone.
  beforeAll(() => {
    Object.assign(globalThis, { jest: { advanceTimersByTime: vi.advanceTimersByTime.bind(vi) } });
  });
  afterAll(() => {
    Reflect.deleteProperty(globalThis, "jest");
  });

  it("an error toast's text is in the role=alert element and a success toast's in the aria-live=polite region", async () => {
    let refuse = true;
    const view = fleet(() => {
      if (refuse) throw new TypeError("Failed to fetch");
      return { body: {} };
    });

    await drain(view.user, "toast-a");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't drain toast-a");
    expect(alert).toHaveTextContent("The daemon did not answer.");

    refuse = false;
    await drain(view.user, "toast-a");
    await screen.findAllByText("toast-a drained");
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("toast-a drained");
  });
});
