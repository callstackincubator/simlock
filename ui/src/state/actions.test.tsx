import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ApiError, type ApiClient, type ApiPath, type WriteOptions } from "../data/api";
import type { ToastSpec } from "../ds";
import { deviceActions, workerActions } from "../model/actions";
import { type Actions, useActions } from "./actions";
import { ConsoleProvider } from "./services";

describe("running an item's action", () => {
  it("passes the update's 100-second bound to the write, and no bound for an action without one", async () => {
    const writes: { path: ApiPath; options: WriteOptions | undefined }[] = [];
    const api = {
      write: (_method: string, path: ApiPath, options?: WriteOptions) => {
        writes.push({ options, path });
        return Promise.resolve(undefined);
      },
    } as unknown as ApiClient;
    let actions: Actions | undefined;
    const Probe = () => {
      actions = useActions();
      return null;
    };
    renderToStaticMarkup(
      <ConsoleProvider
        api={api}
        confirm={(_spec, work) => work()}
        enrol={() => Promise.resolve()}
        setting={() => Promise.resolve()}
        fetch={() => Promise.reject(new Error("unused"))}
        notify={() => undefined}
        preferences={{} as never}
        session={{} as never}
      >
        <Probe />
      </ConsoleProvider>,
    );
    const worker = {
      connection: "connected",
      drained: false,
      id: "w1",
      name: "mac-1",
      updateFacts: { latestVersion: "0.4.0", leased: 0, update: null, version: "0.3.0" },
    } as const;
    const offered = workerActions(worker, "gateway");
    const update = offered.find((action) => action.id === "update-worker");
    const drain = offered.find((action) => action.id === "drain");

    await actions?.run(update!);
    await actions?.run(drain!);

    expect(writes.map((write) => [write.path, write.options?.timeoutMs])).toEqual([
      ["/v1/workers/w1/update", 100_000],
      ["/v1/workers/w1/drain", undefined],
    ]);
  });
});

describe("running Remove phone", () => {
  const [remove] = deviceActions(
    {
      key: "wrk_1/dev_phone",
      model: "iPhone 15",
      physical: true,
      state: "ready",
      udid: "00008110/001A",
    },
    "worker",
  );

  async function runRemove(options: {
    readonly confirmed: boolean;
    readonly refuse?: ApiError;
  }): Promise<{ readonly writes: readonly [string, ApiPath][]; readonly toasts: ToastSpec[] }> {
    const writes: [string, ApiPath][] = [];
    const toasts: ToastSpec[] = [];
    const api = {
      write: (method: string, path: ApiPath) => {
        writes.push([method, path]);
        return options.refuse === undefined ? Promise.resolve({}) : Promise.reject(options.refuse);
      },
    } as unknown as ApiClient;
    let actions: Actions | undefined;
    const Probe = () => {
      actions = useActions();
      return null;
    };
    renderToStaticMarkup(
      <ConsoleProvider
        api={api}
        confirm={(_spec, work) => (options.confirmed ? work() : Promise.resolve())}
        enrol={() => Promise.resolve()}
        setting={() => Promise.resolve()}
        fetch={() => Promise.reject(new Error("unused"))}
        notify={(toast) => toasts.push(toast)}
        preferences={{} as never}
        session={{} as never}
      >
        <Probe />
      </ConsoleProvider>,
    );
    await actions?.run(remove!);
    return { toasts, writes };
  }

  it("sends one DELETE with the UDID encoded after a confirm and toasts, sends nothing when cancelled, and shows the daemon's message when it is refused", async () => {
    const done = await runRemove({ confirmed: true });
    expect(done.writes).toEqual([["DELETE", "/v1/devices/00008110%2F001A"]]);
    expect(done.toasts).toEqual([{ title: "Removed iPhone 15" }]);

    const cancelled = await runRemove({ confirmed: false });
    expect(cancelled.writes).toEqual([]);
    expect(cancelled.toasts).toEqual([]);

    const busy = await runRemove({
      confirmed: true,
      refuse: new ApiError(409, "DEVICE_BUSY", "iPhone 15 is leased: release it first."),
    });
    expect(busy.toasts).toMatchObject([
      {
        description: "iPhone 15 is leased: release it first.",
        title: "Couldn't remove iPhone 15",
        tone: "error",
      },
    ]);
  });
});
