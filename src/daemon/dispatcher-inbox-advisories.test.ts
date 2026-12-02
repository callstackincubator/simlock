import { describe, expect, it } from "vitest";

import { buildDispatcher, session } from "./test-dispatcher.js";

const ADVISORIES = [
  {
    code: "simulator-app-clipboard-sync",
    message: "Simulator.app syncs the Mac's clipboard into every booted simulator.",
  },
  {
    code: "devicehub-clipboard-sync",
    message: "DeviceHub syncs the Mac's clipboard into every booted simulator.",
  },
] as const;

// why: #2065. A driver advisory reaches `doctor.run` only; the console reads `inbox.get`, so it
// never shows one. The Inbox item shape (`condition: "advisory"`, `advisory`) is a proposal.
describe("Dispatcher: inbox.get and driver advisories (#2065)", () => {
  it("inbox.get on a worker lists every advisory its driver reports, as doctor.run does", async () => {
    const { dispatcher, driver } = await buildDispatcher();
    Object.assign(driver, { advisories: () => Promise.resolve(ADVISORIES) });

    const doctor = await dispatcher.dispatch("doctor.run", {}, session({ role: "admin" }));
    const { items } = await dispatcher.dispatch("inbox.get", {}, session({ role: "admin" }));

    expect(doctor.findings.filter((finding) => finding.kind === "driver-advisory")).toEqual([
      {
        code: ADVISORIES[0].code,
        kind: "driver-advisory",
        message: ADVISORIES[0].message,
        platform: "ios",
      },
      {
        code: ADVISORIES[1].code,
        kind: "driver-advisory",
        message: ADVISORIES[1].message,
        platform: "ios",
      },
    ]);
    expect(items.filter((item) => item.condition === ("advisory" as string))).toEqual([
      expect.objectContaining({
        advisory: { ...ADVISORIES[0], platform: "ios" },
        condition: "advisory",
      }),
      expect.objectContaining({
        advisory: { ...ADVISORIES[1], platform: "ios" },
        condition: "advisory",
      }),
    ]);
  });
});
