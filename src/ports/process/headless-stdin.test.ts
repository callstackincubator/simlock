import { Socket } from "node:net";

import { describe, expect, it, vi } from "vitest";

import { HeadlessStdin, type StdinPipePair } from "./headless-stdin.js";

// why: an ordering the runner's surface cannot force: the pair opens on the event loop, so a spawn can come before it opens or after opening failed.
describe("HeadlessStdin hands every spawn the one pair, and an error the caller sees until there is one", () => {
  it("throws a pending error until the pair is open, then returns the same pair every time", async () => {
    const pair: StdinPipePair = { stdin: 7, writeEnd: new Socket() };
    let open: (value: StdinPipePair) => void = () => undefined;
    const stdin = new HeadlessStdin(
      () =>
        new Promise<StdinPipePair>((resolve) => {
          open = resolve;
        }),
    );

    expect(() => stdin.pair()).toThrow(expect.objectContaining({ pending: true }));
    open(pair);
    await vi.waitFor(() => {
      expect(stdin.pair()).toBe(pair);
    });
    expect(stdin.pair()).toBe(pair);
  });

  it("throws the opening failure as its cause, and opens again for the next spawn", async () => {
    const reason = new Error("pipe name taken");
    const pair: StdinPipePair = { stdin: 7, writeEnd: new Socket() };
    const open = vi.fn<() => Promise<StdinPipePair>>();
    open.mockRejectedValueOnce(reason).mockResolvedValueOnce(pair);
    const stdin = new HeadlessStdin(open);

    await vi.waitFor(() => {
      expect(() => stdin.pair()).toThrow(
        expect.objectContaining({ cause: reason, pending: false }),
      );
    });
    await vi.waitFor(() => {
      expect(stdin.pair()).toBe(pair);
    });
    expect(open).toHaveBeenCalledTimes(2);
  });
});
