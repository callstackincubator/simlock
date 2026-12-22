import { describe, expect, it, vi } from "vitest";

import type { PhysicalDevice } from "../driver-api/index.js";
import { wakingQueueAfter } from "./enrollment-wake.js";

const device = { id: "dev_1" } as PhysicalDevice;

describe("wakingQueueAfter", () => {
  it("wakes once after an add commits, answers what the add answered, and wakes nothing when it is refused", async () => {
    const wake = vi.fn();
    const add = vi.fn().mockResolvedValueOnce({ device, reenrolled: false });
    const enrollment = wakingQueueAfter(
      { add, attached: vi.fn(), remove: vi.fn(), setTags: vi.fn() },
      wake,
    );

    const added = await enrollment.add("ios", "UDID");

    expect(added).toEqual({ device, reenrolled: false });
    expect(add).toHaveBeenCalledWith("ios", "UDID");
    expect(wake).toHaveBeenCalledTimes(1);

    add.mockResolvedValueOnce({ device, reenrolled: true });
    const options = { initiator: "operator", tags: ["public-net"] } as const;
    await enrollment.add("ios", "UDID", options);
    expect(add).toHaveBeenLastCalledWith("ios", "UDID", options);
    expect(wake).toHaveBeenCalledTimes(2);

    add.mockRejectedValueOnce(new Error("busy"));
    await expect(enrollment.add("ios", "UDID")).rejects.toThrow("busy");
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("wakes once after a tag change commits, answers what setTags answered, and wakes nothing when it is refused", async () => {
    const wake = vi.fn();
    const setTags = vi.fn().mockResolvedValueOnce(device);
    const enrollment = wakingQueueAfter(
      { add: vi.fn(), attached: vi.fn(), remove: vi.fn(), setTags },
      wake,
    );

    const tagged = await enrollment.setTags("UDID", ["public-net"]);

    expect(tagged).toBe(device);
    expect(setTags).toHaveBeenCalledWith("UDID", ["public-net"]);
    expect(wake).toHaveBeenCalledTimes(1);

    setTags.mockRejectedValueOnce(new Error("unknown"));
    await expect(enrollment.setTags("UDID", [])).rejects.toThrow("unknown");
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("wakes once after a remove commits, answers what the remove answered, and wakes nothing when it is refused", async () => {
    const wake = vi.fn();
    const remove = vi.fn().mockResolvedValueOnce(device);
    const enrollment = wakingQueueAfter(
      { add: vi.fn(), attached: vi.fn(), remove, setTags: vi.fn() },
      wake,
    );

    const removed = await enrollment.remove("UDID");

    expect(removed).toBe(device);
    expect(remove).toHaveBeenCalledWith("UDID");
    expect(wake).toHaveBeenCalledTimes(1);

    remove.mockRejectedValueOnce(new Error("leased"));
    await expect(enrollment.remove("UDID")).rejects.toThrow("leased");
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("answers what attached answered and wakes nothing, since a list changes no record", async () => {
    const wake = vi.fn();
    const listed = { phones: [{ id: "UDID", platform: "ios" as const }], unreadable: [] };
    const attached = vi.fn().mockResolvedValueOnce(listed);
    const enrollment = wakingQueueAfter(
      { add: vi.fn(), attached, remove: vi.fn(), setTags: vi.fn() },
      wake,
    );

    expect(await enrollment.attached()).toBe(listed);
    expect(attached).toHaveBeenCalledTimes(1);
    expect(wake).not.toHaveBeenCalled();
  });
});
